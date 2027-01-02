import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubIssueTracker from "./GitHubIssueTracker.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import * as GitHubRest from "./GitHubRest.ts";

const KEY = "rpm_test-machine-key";
const HOUR = 3_600_000;

interface Call {
  readonly url: string;
  readonly token: string;
  readonly body: Record<string, any>;
}

/** A repopass server and a GitHub that knows only the tokens it gave out. */
function fakeWorld(options: { readonly savedToken?: string } = {}) {
  const calls: Array<Call> = [];
  const world = {
    answers: "normally" as "normally" | "not" | "never",
    lifetime: 8 * HOUR,
    repos: new Map([
      ["acme/web", "github"],
      ["acme/api", "github"],
      ["home/notes", "github"],
      ["friend/tool", "server"],
    ]),
    waiting: new Set<string>(),
    refused: new Set<string>(),
    calls,
    to: (host: string) => calls.filter(({ url }) => new URL(url).host === host),
  };
  let issued = 0;
  let now = 0;
  const token = (kind: string, name: string) => `${kind}_${name.replace("/", ".")}_${++issued}`;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const repopass = (path: string, body: Record<string, any>): Response => {
    const token_expires_at = DateTime.formatIso(DateTime.makeUnsafe(now + world.lifetime));
    if (path === "/v1/passes/public")
      return json({ token: token("ghu", "public"), token_expires_at });
    if (path === "/v1/passes/list") {
      const owners = new Map<string, Array<string>>();
      for (const [repo, via] of world.repos) {
        const key = via === "server" ? repo : repo.split("/")[0]!;
        owners.set(key, [...(owners.get(key) ?? []), repo]);
      }
      return json({
        tokens: [...owners].map(([key, repos]) => ({
          owner: key.split("/")[0],
          repos,
          token: token(key.includes("/") ? "rpp" : "ghu", key),
          token_expires_at,
          via: key.includes("/") ? "server" : "github",
          ...(key.includes("/") ? { api_host: "pass.test" } : {}),
        })),
      });
    }
    if (world.waiting.has(body.repo)) {
      const request = { id: "req_7", title: `Use the repository ${body.repo}` };
      return json({ request }, 202);
    }
    const server = world.repos.get(body.repo) === "server";
    return json({
      token: token(server ? "rpp_write" : "ghu_write", body.repo),
      token_expires_at,
      via: server ? "server" : "github",
      ...(server ? { api_host: "pass.test" } : {}),
    });
  };
  const github = (path: string, call: Call): Response => {
    if (world.refused.has(call.token)) return json({ message: "Bad credentials" }, 401);
    if (!path.endsWith("graphql")) return json({ login: "octo", id: 1, number: 9, html_url: "u" });
    const data = call.body.query.startsWith("mutation")
      ? { addComment: { clientMutationId: null } }
      : {
          repository: {
            pullRequest: { id: "PR_1" },
            issue: { id: "I_1", state: "OPEN", stateReason: null },
          },
        };
    return json({ data });
  };

  const http = HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const url = new URL(request.url);
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
      const call: Call = {
        url: request.url,
        token: request.headers.authorization?.replace("Bearer ", "") ?? "",
        body: JSON.parse(text),
      };
      calls.push(call);
      if (!url.pathname.startsWith("/v1/")) {
        return HttpClientResponse.fromWeb(request, github(url.pathname, call));
      }
      assert.equal(call.token, KEY);
      assert.equal(call.body.holder, "t3-server");
      if (world.answers === "never") return yield* Effect.never;
      const answer = world.answers === "not" ? json({}, 502) : repopass(url.pathname, call.body);
      return HttpClientResponse.fromWeb(request, answer);
    }),
  );
  const layer = GitHubPullRequestApi.layer.pipe(
    Layer.provideMerge(GitHubAppAccess.layer),
    Layer.provideMerge(GitHubRest.layerWithDependencies),
    Layer.provideMerge(SourceControlRateLimit.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                hosts: { "github.com": { enabled: true, account: "work" } },
                tokens: options.savedToken ? { "github.com": options.savedToken } : {},
              },
            },
          }),
        }),
        FeatureFlags.layerTest(),
        NodeCrypto.layer,
        FileSystem.layerNoop({ readFileString: () => Effect.succeed(`${KEY}\n`) }),
        Layer.succeed(HttpClient.HttpClient, http),
      ),
    ),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        REPOPASS_URL: "https://pass.test/",
        REPOPASS_KEY_FILE: "/run/key",
      }),
    ),
  );
  return { world, layer };
}

const pullRequest = (repository: string) => ({
  cwd: "/w",
  host: "github.com",
  repository,
  number: 7,
});
/** One read of a repository, as the lists and pages make them. */
const readAs = Effect.fnUntraced(function* (repository: string) {
  const rest = yield* GitHubRest.GitHubRest;
  return yield* rest.withRepositoryAccount(
    { host: "github.com", repository },
    rest.rest({ host: "github.com", operation: "read", path: `repos/${repository}/pulls` }),
  );
});

describe("Repopass", () => {
  it.effect("reads with one token for each account, and asks for a pass for each change", () => {
    const { world, layer } = fakeWorld();
    world.waiting.add("home/notes");
    return Effect.gen(function* () {
      const provider = yield* GitHubPullRequestProvider.make;
      const issues = yield* GitHubIssueTracker.make;

      for (const repository of ["acme/web", "Acme/API", "home/notes", "friend/tool"])
        yield* readAs(repository);
      assert.deepEqual(
        world.calls.map(({ url, token }) => [url, token]),
        [
          ["https://pass.test/v1/passes/list", KEY],
          ["https://api.github.com/repos/acme/web/pulls", "ghu_acme_1"],
          ["https://api.github.com/repos/Acme/API/pulls", "ghu_acme_1"],
          ["https://api.github.com/repos/home/notes/pulls", "ghu_home_2"],
          ["https://pass.test/api/v3/repos/friend/tool/pulls", "rpp_friend.tool_3"],
        ],
      );

      world.calls.length = 0;
      yield* provider.comment({ ...pullRequest("acme/web"), body: "hi" });
      yield* provider.comment({ ...pullRequest("friend/tool"), body: "hi" });
      yield* issues.comment({
        host: "github.com",
        cwd: "/w",
        scope: "acme/api",
        key: "7",
        body: "",
      });
      assert.deepEqual(
        world.calls.map(({ url, token }) => [url, token]),
        [
          ["https://api.github.com/graphql", "ghu_acme_1"],
          ["https://pass.test/v1/passes", KEY],
          ["https://api.github.com/graphql", "ghu_write_acme.web_4"],
          ["https://pass.test/api/graphql", "rpp_friend.tool_3"],
          ["https://pass.test/v1/passes", KEY],
          ["https://pass.test/api/graphql", "rpp_write_friend.tool_5"],
          ["https://api.github.com/graphql", "ghu_acme_1"],
          ["https://pass.test/v1/passes", KEY],
          ["https://api.github.com/repos/acme/api/issues/7/comments", "ghu_write_acme.api_6"],
        ],
      );
      assert.include(world.calls[1]!.body, { repo: "acme/web", access: "write" });

      const waiting = yield* Effect.flip(
        provider.comment({ ...pullRequest("home/notes"), body: "hi" }),
      );
      assert.include(
        waiting.detail,
        "approve this in repopass first: Use the repository home/notes",
      );
      assert.equal(world.to("api.github.com").at(-1)!.token, "ghu_home_2");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "replaces a token that GitHub refuses, once, and asks about a missing repository",
    () => {
      const { world, layer } = fakeWorld();
      const asked = () => world.calls.filter(({ url }) => url.endsWith("/v1/passes/list")).length;
      return Effect.gen(function* () {
        yield* readAs("acme/web");
        world.refused.add("ghu_acme_1");
        yield* readAs("acme/web");
        assert.equal(asked(), 2);
        world.refused.add("ghu_acme_4");
        for (let read = 0; read < 3; read++) {
          const error = yield* Effect.flip(readAs("acme/web"));
          assert.include(error.message, "GitHub refused the access that repopass gave");
        }
        assert.equal(asked(), 2);

        // A public repository that is on no list never makes more than one question a minute.
        for (let read = 0; read < 10; read++) {
          yield* TestClock.adjust("30 seconds");
          yield* readAs("other/public");
        }
        assert.equal(world.calls.at(-1)!.token.startsWith("ghu_public"), true);
        assert.equal(asked(), 7);
        world.repos.set("other/public", "github");
        yield* TestClock.adjust("1 minute");
        yield* readAs("other/public");
        assert.equal(world.calls.at(-1)!.token.startsWith("ghu_other"), true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "keeps its tokens while repopass is gone or slow, and then says so once a minute",
    () => {
      const { world, layer } = fakeWorld();
      world.lifetime = HOUR;
      return Effect.gen(function* () {
        yield* readAs("acme/web");
        world.answers = "not";
        yield* TestClock.adjust("58 minutes");
        yield* readAs("acme/web");
        assert.equal(world.to("pass.test").length, 2);

        world.answers = "never";
        yield* TestClock.adjust("3 minutes");
        const slow = yield* Effect.forkChild(
          Effect.all([Effect.flip(readAs("acme/web")), Effect.flip(readAs("home/notes"))], {
            concurrency: 2,
          }),
        );
        yield* TestClock.adjust("10 seconds");
        for (const error of yield* Fiber.join(slow))
          assert.include(error.message, "can't reach repopass at pass.test (no answer in time)");
        assert.equal(world.to("pass.test").length, 3);

        world.answers = "normally";
        yield* TestClock.adjust("1 minute");
        yield* readAs("acme/web");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps every secret out of logs, spans, errors and the environment of agents", () => {
    const { world, layer } = fakeWorld();
    const seen: Array<unknown> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        seen.push(span.attributes, span.events);
        return span;
      },
    });
    return Effect.gen(function* () {
      const provider = yield* GitHubPullRequestProvider.make;
      yield* provider.comment({ ...pullRequest("acme/web"), body: "hi" });
      world.answers = "not";
      const error = yield* Effect.flip(
        provider.comment({ ...pullRequest("friend/tool"), body: "hi" }),
      );
      yield* Effect.logError("change failed", error);
      seen.push(error, error.message);
      const agentEnvironment = yield* GitHubAgentEnvironment.make;
      assert.deepEqual(yield* agentEnvironment("/w"), {});
      const text = seen
        .map((value) => (value instanceof Map ? JSON.stringify([...value]) : String(value)))
        .concat(JSON.stringify(seen))
        .join("\n");
      assert.notMatch(text, /ghu_|rpp_|rpm_/);
    }).pipe(
      Effect.provide(
        Layer.merge(layer, Logger.layer([Logger.make(({ message }) => seen.push(message))])),
      ),
      Effect.withTracer(tracer),
    );
  });

  it.effect("lets a token saved in Settings win", () => {
    const { world, layer } = fakeWorld({ savedToken: "saved" });
    return Effect.gen(function* () {
      const provider = yield* GitHubPullRequestProvider.make;
      yield* provider.comment({ ...pullRequest("friend/tool"), body: "hi" });
      assert.deepEqual(
        world.calls.map(({ url, token }) => [url, token]),
        [
          ["https://api.github.com/graphql", "saved"],
          ["https://api.github.com/graphql", "saved"],
        ],
      );
    }).pipe(Effect.provide(layer));
  });
});
