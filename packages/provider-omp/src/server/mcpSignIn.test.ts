import { assert, describe, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { makeFakeOmp, makeFakeOmpAdapter } from "./fakeOmp.testkit.ts";

const layerTest = AdapterHarness.testLayer();
const SERVER = "lab own";
const CALLBACK = "http://localhost:3000/callback";

const open = Effect.gen(function* () {
  const fake = yield* makeFakeOmp({
    respond: (record) =>
      String(record.message).startsWith("/mcp reauth ")
        ? {
            id: record.id,
            type: "response",
            command: "prompt",
            success: true,
            data: { agentInvoked: false },
          }
        : undefined,
  });
  const harness = yield* AdapterHarness.open(yield* makeFakeOmpAdapter(fake), { model: "default" });
  const thread = yield* harness.ensureThread();
  yield* thread.turn("Hello");
  const mcpSignIn = harness.session.mcpSignIn!;
  const input = { providerThread: thread.currentProviderThread(), server: SERVER };
  const print = (...texts: ReadonlyArray<string>) =>
    fake.process().emit(...texts.map((text) => ({ type: "command_output", text })));
  const page = (redirectUri: string, state: string) =>
    `http://127.0.0.1:9/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;
  const start = Effect.fn("start")(function* (...texts: ReadonlyArray<string>) {
    const started = yield* mcpSignIn
      .start(input)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* print(...texts);
    return yield* Fiber.join(started);
  });
  /** What omp 19.8.14 prints until it waits for the browser. */
  const startAt = (redirectUri: string, state: string) =>
    start(
      `Reauthorizing "${SERVER}"… opening your browser (5 minute timeout).`,
      `━━━ OAuth Authorization Required ━━━\nOpening your browser to authorize. If it did not open:\n${page(redirectUri, state)}`,
      "Waiting for you to finish in the browser…",
    );
  const requested: Array<string> = [];
  const complete = (callbackUrl: string) =>
    mcpSignIn.complete({ ...input, callbackUrl }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, (url) => {
        requested.push(String(url));
        return Promise.resolve(new Response("ok"));
      }),
    );
  return { fake, harness, thread, input, print, page, start, startAt, complete, requested };
});

describe("OmpMcpSignIn", () => {
  it.effect("requests only the running sign-in's own local address, and waits for omp", () =>
    Effect.gen(function* () {
      const omp = yield* open;
      assert.deepEqual(yield* omp.startAt(CALLBACK, "s1"), {
        authorizationUrl: omp.page(CALLBACK, "s1"),
      });

      for (const wrong of [
        `${CALLBACK}?code=c&state=other`,
        `http://localhost:3000/admin?code=c&state=s1`,
        `http://localhost:3001/callback?code=c&state=s1`,
        `http://example.com:3000/callback?code=c&state=s1`,
      ]) {
        const error = yield* omp.complete(wrong).pipe(Effect.flip);
        assert.include(error.message, "isn't from this sign-in");
      }
      assert.isEmpty(omp.requested);

      const completed = yield* omp
        .complete(`${CALLBACK}?code=c&state=s1`)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* omp.print(
        "Finishing sign-in…",
        `✓ Reauthorized "${SERVER}" (user config). Server reconnected.`,
      );
      yield* Fiber.join(completed);
      assert.deepEqual(omp.requested, [`${CALLBACK}?code=c&state=s1`]);

      // A browser on omp's machine reaches omp's page by itself, and the pasted address is not needed.
      yield* omp.startAt(CALLBACK, "s3");
      yield* omp.print(`✓ Reauthorized "${SERVER}" (user config). Server reconnected.`);
      yield* omp.thread.turn("Next");
      yield* omp.complete("nothing");

      yield* omp.startAt("http://10.0.0.5:3000/callback", "s2");
      const remote = yield* omp
        .complete("http://10.0.0.5:3000/callback?code=c&state=s2")
        .pipe(Effect.flip);
      assert.include(remote.message, "10.0.0.5:3000");
      assert.lengthOf(omp.requested, 1);
      // None of what omp printed belongs in the conversation.
      yield* omp.thread.turn("Next");
      assert.notInclude(JSON.stringify(omp.harness.turnItems()), "eauthoriz");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says so when omp refuses, cancels or gives up", () =>
    Effect.gen(function* () {
      const omp = yield* open;
      const refused = yield* omp
        .start(`Server "${SERVER}" is disabled. Run /mcp enable ${SERVER} first.`)
        .pipe(Effect.flip);
      assert.include(refused.message, `/mcp reauth ${SERVER}`);

      yield* omp.startAt(CALLBACK, "s1");
      // A second start cancels the first, whose end must not count for the second.
      const again = yield* omp.start(
        `Reauthorizing "${SERVER}"… opening your browser (5 minute timeout).`,
        `Reauthorization cancelled for "${SERVER}".`,
        `━━━ OAuth Authorization Required ━━━\nOpening your browser to authorize. If it did not open:\n${omp.page(CALLBACK, "s2")}`,
      );
      assert.equal(again.authorizationUrl, omp.page(CALLBACK, "s2"));
      const stale = yield* omp.complete(`${CALLBACK}?code=c&state=s1`).pipe(Effect.flip);
      assert.include(stale.message, "isn't from this sign-in");

      yield* omp.print(
        `Failed to reauthorize server "${SERVER}": OAuth flow timed out. Please try again.`,
      );
      // The turn proves that the session has read the line before it.
      yield* omp.thread.turn("Next");
      const late = yield* omp.complete(`${CALLBACK}?code=c&state=s2`).pipe(Effect.flip);
      assert.include(late.message, "ran out of time");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers a sign-in for a server that refused omp, until it connects", () =>
    Effect.gen(function* () {
      const omp = yield* open;
      const { startupFailures } = yield* McpProviderSessions.McpProviderSessions;
      const report = Effect.fn("report")(function* (status: object) {
        yield* omp.fake.process().emit({
          type: "extension_ui_request",
          id: "status",
          method: "setStatus",
          statusKey: "t3-mcp-status",
          statusText: JSON.stringify({ serverName: SERVER, ...status }),
        });
        yield* omp.thread.turn("Next");
        return yield* startupFailures;
      });
      const [failure] = yield* report({ type: "failed", error: "HTTP 401: " });
      assert.deepInclude(failure, {
        name: SERVER,
        signIn: { threadId: omp.thread.threadId, providerThreadId: omp.input.providerThread.id },
      });
      assert.notProperty((yield* report({ type: "failed", error: "HTTP 500: " }))[0], "signIn");
      assert.isEmpty(yield* report({ type: "connected" }));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
