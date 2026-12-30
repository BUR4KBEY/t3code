import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as NodeURL from "node:url";

import { accountPrompt, OMP_ACCOUNT_COMMAND, type OmpAccount, RESEND_PROMPT } from "./account.ts";
import { decodeOmpUsageReport, prepareOmpIntegration } from "./integration.ts";
import { decodeOmpPlan, OMP_PLAN_COMMAND, readPlanPrompt } from "./plan.ts";
import { decodeOmpShellJobs, OMP_SHELL_JOBS_STATUS_KEY } from "./shellJobs.ts";

const mcpSession: McpProviderSessionConfig = {
  environmentId: EnvironmentId.make("environment-omp"),
  threadId: ThreadId.make("thread-omp"),
  providerSessionId: "session-omp",
  providerInstanceId: ProviderInstanceId.make("omp"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer thread-token",
  browserToolsAvailable: false,
  tools: {
    servers: [
      {
        name: "odd",
        transport: {
          type: "http",
          url: "https://example.com/mcp",
          headers: [{ name: "X-Key", value: "!echo ${HOME}", sensitive: true }],
        },
      },
    ],
    disabledSkills: [],
    fingerprint: "",
  },
};

/** What T3's extension, which runs in this process here, tells omp to send as the account. */
const accountInEnvironment = () => process.env.T3_OMP_ACCOUNT_TEST;

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The `on` of an extension API, and a way to fire what was registered. */
const makeEvents = () => {
  const handlers: Array<readonly [string, Handler]> = [];
  return {
    on: (event: string, handler: Handler) => void handlers.push([event, handler]),
    fire: (event: string, payload: unknown, ctx: unknown) => {
      for (const [name, handler] of handlers) if (name === event) handler(payload, ctx);
    },
  };
};

describe("prepareOmpIntegration", () => {
  it.effect("keeps the thread's token in a private file that ends with the session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const directory = yield* Effect.scoped(
        Effect.gen(function* () {
          const { args, env } = yield* prepareOmpIntegration({
            cacheDir,
            environment: { PATH: "/usr/bin", T3_ACP_MCP_AUTHORIZATION: "Bearer parent-token" },
            mcpSession,
            runtimeMode: "approval-required",
            folders: { cwd: "/work/app" },
          });
          const extension = args.at(-1) ?? "";
          assert.deepEqual(args, ["--approval-mode", "always-ask", "--extension", extension]);
          assert.notInclude(JSON.stringify([args, env]), "-token");

          assert.include(yield* fs.readFileString(`${extension}/index.js`), "before_agent_start");
          const file = `${extension}/.mcp.json`;
          assert.strictEqual(Number((yield* fs.stat(file)).mode) & 0o777, 0o600);
          const { mcpServers } = JSON.parse(yield* fs.readFileString(file));
          assert.strictEqual(mcpServers["t3-code"].headers.Authorization, "Bearer thread-token");
          // omp would run a header that starts with `!`; it reads a variable's value as it is.
          assert.strictEqual(env[mcpServers.odd.headers["X-Key"]], "!echo ${HOME}");
          return extension;
        }),
      );
      assert.isFalse(yield* fs.exists(directory));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an agent's whole spend once and only a cache lifetime omp knows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { args } = yield* prepareOmpIntegration({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
        folders: { cwd: "/work/app" },
      });
      const extension: {
        default: (pi: unknown) => void;
      } = yield* Effect.promise(
        () => import(NodeURL.pathToFileURL(`${args.at(-1)}/index.js`).href),
      );

      const events = makeEvents();
      const reports: Array<string> = [];
      const session = {
        getSubagentTreeSpend: () => ({ cost: 3 }),
        getPromptCacheStatus: () => ({
          state: "warm",
          tier: "short",
          touchedAt: 100,
          expiresAt: 300_100,
        }),
      };
      extension.default({
        on: events.on,
        events: { on: () => {} },
        registerCommand: () => {},
        pi: { AgentRegistry: { global: () => ({ get: () => ({ session }) }) } },
      });
      const reply = (model: object, agent: object = { kind: "main", id: "Main" }) =>
        events.fire(
          "turn_end",
          { message: { role: "assistant", model: "m", timestamp: 90, stopReason: "stop" } },
          {
            agent,
            model,
            getContextUsage: () => ({ tokens: 10, contextWindow: 100 }),
            // The finished subagent's 2 are in the task result, and again in the tree's 3.
            sessionManager: {
              getUsageStatistics: () => ({ cost: 7, subagentCost: 2 }),
              getSessionFile: () => "/s.jsonl",
            },
            ui: { setStatus: (_key: string, text: string) => reports.push(text) },
          },
        );
      reply({ promptCache: { short: 300 } });
      reply({});
      // omp counts a subagent in its own tree.
      session.getSubagentTreeSpend = () => ({ cost: 5 + 3 });
      reply({}, { kind: "sub", id: "Anna", parentId: "Main" });
      const usages = reports.map((text) => Option.getOrThrow(decodeOmpUsageReport(text)).usage);
      const cost = { amount: 8, currency: "USD", subagentAmount: 3 };
      assert.deepEqual(usages[0]?.cost, cost);
      assert.deepEqual(usages[2]?.cost, cost);
      assert.deepEqual(
        usages.slice(0, 2).map((usage) => usage.lastModelRequest),
        [
          { model: "m", startedAt: 100, promptCacheTtlMs: 300_000 },
          { model: "m", startedAt: 90 },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names hidden values from the folder's path and no others", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { args } = yield* prepareOmpIntegration({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
        folders: { cwd: "/work/app" },
      });
      const extension: {
        default: (pi: unknown) => void;
      } = yield* Effect.promise(
        () => import(NodeURL.pathToFileURL(`${args.at(-1)}/index.js`).href),
      );
      const events = makeEvents();
      const statuses: Array<string> = [];
      const values: Record<string, string> = { "$$A1:L$$": "zebra", "$$B2:M$$": "real-Secret" };
      const obfuscator = {
        // A value omp cannot tell from the path's text must not be named either.
        obfuscate: (text: string) => `${text.replace("zebra", "$$$$A1:L$$$$")}$$B2:M$$`,
        deobfuscate: (code: string) => values[code] ?? code,
      };
      extension.default({
        on: events.on,
        events: { on: () => {} },
        registerCommand: () => {},
        pi: { AgentRegistry: { global: () => ({ get: () => ({ session: { obfuscator } }) }) } },
      });
      const ctx = {
        agent: { kind: "main", id: "Main" },
        cwd: "/work/zebra",
        ui: { setStatus: (_key: string, text: string) => statuses.push(text) },
      };
      events.fire("before_agent_start", { systemPrompt: [] }, ctx);
      events.fire("before_agent_start", { systemPrompt: [] }, ctx);
      assert.deepEqual(statuses, ['{"A1:L":"zebra"}']);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lists the thread's `&` commands and ends those of a stopped subagent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { args } = yield* prepareOmpIntegration({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
        folders: { cwd: "/work/app" },
      });
      const extension: {
        default: (pi: unknown) => void;
      } = yield* Effect.promise(
        () => import(NodeURL.pathToFileURL(`${args.at(-1)}/index.js`).href),
      );
      const events = makeEvents();
      const command = { id: "sleep-2", label: "( sleep 30 )", origin: "shellChild", owner: "Anna" };
      const moved = { id: "sleep-1", label: "make", origin: "command", owner: "Main" };
      let jobs = [moved, command];
      let changed = () => {};
      let status = "running";
      const asyncJobManager = {
        onJobsChanged: (listener: () => void) => {
          changed = listener;
          return () => {};
        },
        getRunningJobs: ({ ownerId }: { ownerId: string }) =>
          jobs.filter(({ owner }) => owner === ownerId),
      };
      extension.default({
        on: events.on,
        events: { on: () => {} },
        registerCommand: () => {},
        pi: {
          AgentRegistry: {
            global: () => ({ get: () => ({ status, session: { asyncJobManager } }) }),
          },
        },
      });
      const lists: Array<unknown> = [];
      events.fire(
        "session_start",
        {},
        {
          agent: { kind: "main", id: "Main" },
          ui: {
            setStatus: (key: string, text: string) =>
              key === OMP_SHELL_JOBS_STATUS_KEY &&
              lists.push(Option.getOrThrow(decodeOmpShellJobs(text))),
          },
        },
      );
      const cancelled: Array<string> = [];
      const endTurn = () =>
        events.fire(
          "turn_end",
          { message: { role: "assistant" } },
          {
            agent: { kind: "sub", id: "Anna", parentId: "Main" },
            getAsyncJobSnapshot: () => ({ running: [command] }),
            cancelAsyncJob: (id: string) => cancelled.push(id),
          },
        );
      changed();
      endTurn();
      assert.isEmpty(cancelled);
      // The subagent finished and handed its command on.
      jobs = [moved, { ...command, owner: "Main" }];
      changed();
      changed();
      jobs = [];
      changed();
      assert.deepEqual(lists, [[], [["sleep-2", "( sleep 30 )"]], []]);

      status = "aborted";
      endTurn();
      assert.deepEqual(cancelled, ["sleep-2"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("hides secrets in a plan, and sends no more than the start of a large one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const { args } = yield* prepareOmpIntegration({
        cacheDir,
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
        folders: { cwd: "/work/app" },
      });
      const extension: {
        default: (pi: unknown) => void;
      } = yield* Effect.promise(
        () => import(NodeURL.pathToFileURL(`${args.at(-1)}/index.js`).href),
      );
      let run = (_args: string, _ctx: unknown) => Promise.resolve();
      const obfuscator = { obfuscate: (text: string) => text.replaceAll("s3cret", "$$$$A1:L$$$$") };
      let session: object | undefined = { obfuscator };
      extension.default({
        on: () => {},
        events: { on: () => {} },
        registerCommand: (name: string, command: { handler: typeof run }) => {
          if (name === OMP_PLAN_COMMAND) run = command.handler;
        },
        pi: { AgentRegistry: { global: () => ({ get: () => session && { session } }) } },
      });
      const file = `${cacheDir}/demo-plan.md`;
      const read = Effect.fnUntraced(function* () {
        const statuses: Array<string> = [];
        yield* Effect.promise(() =>
          run(readPlanPrompt("ui", file).slice(OMP_PLAN_COMMAND.length + 2), {
            agent: { id: "Main" },
            ui: { setStatus: (_key: string, text: string) => statuses.push(text) },
          }),
        );
        return Option.getOrThrow(decodeOmpPlan(statuses[0]));
      });
      assert.deepEqual(yield* read(), { id: "ui", problem: "unreadable" });
      yield* fs.writeFileString(file, "# Demo\nUse s3cret");
      assert.deepEqual(yield* read(), { id: "ui", text: "# Demo\nUse $$A1:L$$" });
      yield* fs.writeFileString(file, `# Demo\nUse s3cret\n${"x".repeat(300_000)}`);
      const large = yield* read();
      assert.strictEqual(large.problem, "large");
      assert.isBelow(large.text!.length, 2_100);
      assert.notInclude(large.text, "s3cret");
      yield* fs.writeFileString(file, "Use s3cret");
      session = { obfuscator: undefined };
      assert.deepEqual(yield* read(), { id: "ui", text: "Use s3cret" });
      // A later omp can move or change its filter. Then the text must not leave the plan file.
      for (const changed of [
        undefined,
        {},
        { obfuscator: null },
        { obfuscator: {} },
        { obfuscator: { obfuscate: () => undefined } },
        { obfuscator: { obfuscate: () => Promise.resolve("Use s3cret") } },
      ]) {
        session = changed;
        assert.deepEqual(yield* read(), { id: "ui", problem: "unreadable" });
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the picked account when omp reruns the extension for a subagent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { args } = yield* prepareOmpIntegration({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
        folders: { cwd: "/work/app" },
      });
      const extension: {
        default: (pi: unknown) => void;
      } = yield* Effect.promise(
        () => import(NodeURL.pathToFileURL(`${args.at(-1)}/index.js`).href),
      );
      const providers = new Map<string, unknown>();
      let command = (_args: string) => Promise.resolve();
      // omp drops what an extension registered before it runs it for another session.
      const openSession = () => {
        providers.clear();
        extension.default({
          on: () => {},
          events: { on: () => {} },
          registerCommand: (name: string, { handler }: { handler: typeof command }) => {
            if (name === OMP_ACCOUNT_COMMAND) command = handler;
          },
          registerProvider: (name: string, config: unknown) => providers.set(name, config),
          unregisterProvider: (name: string) => providers.delete(name),
        });
        return [...providers];
      };
      const pick = (account: OmpAccount | undefined) =>
        Effect.promise(() => command(accountPrompt(account).slice(OMP_ACCOUNT_COMMAND.length + 2)));

      assert.isEmpty(openSession());
      yield* pick({ provider: "test", account: "a.json" });
      const pinned: Array<[string, unknown]> = [
        ["test", { headers: { "X-Prox-Account": "T3_OMP_ACCOUNT_TEST" } }],
      ];
      assert.deepEqual([...providers], pinned);
      assert.deepEqual(openSession(), pinned);
      assert.deepEqual(openSession(), pinned);

      assert.strictEqual(accountInEnvironment(), "a.json");
      yield* pick(undefined);
      // Subagents that still run read it at their next request.
      assert.strictEqual(accountInEnvironment(), " ");
      assert.isEmpty([...providers]);
      assert.isEmpty(openSession());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends only the requests again that wait between two attempts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { args } = yield* prepareOmpIntegration({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
        folders: { cwd: "/work/app" },
      });
      const extension: {
        default: (pi: unknown) => void;
      } = yield* Effect.promise(
        () => import(NodeURL.pathToFileURL(`${args.at(-1)}/index.js`).href),
      );
      const restarted: Array<string> = [];
      const agent = (name: string, attemptStartedAt: number) => ({
        session: { requests: { live: { attemptStartedAt, restart: () => restarted.push(name) } } },
      });
      const agents = [
        agent("limited", Number.MAX_SAFE_INTEGER),
        agent("replying", 0),
        agent("limited subagent", Number.MAX_SAFE_INTEGER),
        { session: { requests: { live: undefined } } },
        { session: null },
      ];
      let command = (_args: string) => Promise.resolve();
      extension.default({
        on: () => {},
        events: { on: () => {} },
        registerCommand: (name: string, { handler }: { handler: typeof command }) => {
          if (name === OMP_ACCOUNT_COMMAND) command = handler;
        },
        pi: { AgentRegistry: { global: () => ({ list: () => agents }) } },
      });
      yield* Effect.promise(() => command(RESEND_PROMPT.slice(OMP_ACCOUNT_COMMAND.length + 2)));
      assert.deepEqual(restarted, ["limited", "limited subagent"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("asks in modes omp cannot enforce, also without T3 tools", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { args } = yield* prepareOmpIntegration({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
        folders: { cwd: "/work/app" },
      });
      assert.deepEqual(args.slice(0, 2), ["--approval-mode", "always-ask"]);
      assert.isFalse(yield* fs.exists(`${args.at(-1)}/.mcp.json`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tells the agent about the thread's folders, also without T3 tools", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { args } = yield* prepareOmpIntegration({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        environment: {},
        mcpSession: null,
        runtimeMode: "auto-accept-edits",
        folders: {
          cwd: "/work/app",
          workspace: {
            folders: [{ name: "API", path: "/work/api", isGitRepository: true }],
            extraRoots: ["/work/api"],
          },
        },
      });
      const extension = args.at(-1) ?? "";
      assert.deepEqual(args.slice(0, -1), [
        "--approval-mode",
        "write",
        "--add-dir",
        "/work/api",
        "--extension",
      ]);
      assert.include(
        yield* fs.readFileString(`${extension}/runtime.txt`),
        "- API (Git repository): /work/api",
      );
      assert.isFalse(yield* fs.exists(`${extension}/.mcp.json`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
