import * as NodeNet from "node:net";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import {
  extractOmpElicitationForm,
  extractOmpSubagentUpdates,
  makeOmpBridgeHost,
  omitsOmpToolRow,
  ompOutageRetryAt,
  ompUsageLimitResetAt,
  restoreFolderNames,
} from "./ompAcp.ts";
import { isOmpCommand } from "../settings.ts";
import { acpRegistryPromptFailure } from "./adapter.ts";

describe("extractOmpElicitationForm", () => {
  const otherField = (title: string) => ({
    type: "string",
    title: `${title} — Other`,
    description: "Your own answer instead",
  });
  // omp 19.8 `ask`, two fieldsets with radios named `a` and `b`, as sent to T3.
  const htmlAsk = (message: string): Parameters<typeof extractOmpElicitationForm>[0] => ({
    sessionId: "session-1",
    mode: "form",
    message,
    requestedSchema: {
      type: "object",
      properties: {
        a: {
          type: "string",
          title: "Test A: pick a color",
          oneOf: [
            { const: "red", title: "Red" },
            { const: "blue", title: "Blue" },
          ],
        },
        a__other: otherField("Test A: pick a color"),
        b: {
          type: "string",
          title: "Test B: pick a size",
          oneOf: [
            { const: "small", title: "Small" },
            { const: "large", title: "Large" },
          ],
        },
        b__other: otherField("Test B: pick a size"),
      },
    },
  });

  it("asks each HTML fieldset by its legend and round-trips typed answers", () => {
    const form = extractOmpElicitationForm(htmlAsk("Fill in the form"));
    assert.deepEqual(
      form?.questions.map(({ header, question, options }) => ({
        header,
        question,
        options: options.map(({ label, value }) => [label, value]),
      })),
      [
        {
          header: "Question 1",
          question: "Test A: pick a color",
          options: [
            ["Red", "red"],
            ["Blue", "blue"],
          ],
        },
        {
          header: "Question 2",
          question: "Test B: pick a size",
          options: [
            ["Small", "small"],
            ["Large", "large"],
          ],
        },
      ],
    );
    assert.deepEqual(form?.respond({ a: "red", b: "Medium, please" }), {
      action: "accept",
      content: { a: "red", b__other: "Medium, please" },
    });
    // A form's intro text heads its questions instead of the numbered label.
    assert.deepEqual(
      extractOmpElicitationForm(htmlAsk("Pick for the demo."))?.questions.map((q) => q.header),
      ["Pick for the demo.", "Pick for the demo."],
    );
  });

  it("shows a text or number field's description as its placeholder, not its question", () => {
    const form = extractOmpElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "Fill in the form",
      requestedSchema: {
        type: "object",
        properties: {
          width: { type: "number", title: "Tab width", minimum: 1, maximum: 8, default: 2 },
          name: { type: "string", title: "Project name", description: "my-project" },
          features: {
            type: "array",
            title: "Editor features",
            items: { anyOf: [{ const: "lsp", title: "LSP" }] },
          },
          features__other: {
            type: "string",
            title: "Editor features — Other",
            description: "Another answer, added to those checked",
          },
        },
      },
    });
    assert.deepEqual(
      form?.questions.map(({ id, header, question, placeholder, initialAnswer }) => ({
        id,
        header,
        question,
        placeholder,
        initialAnswer,
      })),
      [
        {
          id: "width",
          header: "Question 1",
          question: "Tab width",
          placeholder: undefined,
          initialAnswer: "2",
        },
        {
          id: "name",
          header: "Question 2",
          question: "Project name",
          placeholder: "my-project",
          initialAnswer: undefined,
        },
        {
          id: "features",
          header: "Question 3",
          question: "Editor features",
          placeholder: "Another answer, added to those checked",
          initialAnswer: undefined,
        },
      ],
    );
  });

  it("keeps omp's askDialog qN form", () => {
    const form = extractOmpElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "Questions",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Which color?",
            oneOf: [{ const: "red", title: "Red" }],
          },
          q1__other: { type: "string", title: "Other (type your own)" },
        },
      },
    });
    assert.deepEqual(
      form?.questions.map(({ header, question }) => [header, question]),
      [["Question 1", "Which color?"]],
    );
    assert.deepEqual(form?.respond({ q1: "Teal" }), {
      action: "accept",
      content: { q1__other: "Teal" },
    });
  });
});

describe("ompUsageLimitResetAt", () => {
  const now = Date.parse("2026-12-19T13:12:00.000Z");
  it("reads the reset time from a relayed 429", () => {
    assert.equal(
      ompUsageLimitResetAt(
        "Internal error: Provider request failed: 429 All credentials for model gpt-6.3-astra are cooling down (type=rate_limit_error param=model_cooldown) retry-after-ms=7644000",
        now,
      ),
      "2026-12-19T15:19:24.000Z",
    );
  });
  it("ignores other failures", () => {
    assert.isUndefined(
      ompUsageLimitResetAt("Provider request failed: 500 retry-after-ms=1000", now),
    );
    assert.isUndefined(ompUsageLimitResetAt("Provider request failed: 429 slow down", now));
  });
});

describe("acpRegistryPromptFailure for omp", () => {
  const failure = (code: number, errorMessage: string, data?: unknown) =>
    acpRegistryPromptFailure("omp", new AcpErrors.AcpRequestError({ code, errorMessage, data }));
  it("resumes after a relayed 429 but not after other internal errors", () => {
    const limited = failure(-32603, "Provider request failed: 429 slow down retry-after-ms=60000");
    assert.equal(limited.class, "usage_limit");
    assert.equal(limited.retryable, true);
    assert.isString(limited.resetAt);
    assert.equal(failure(-32603, "Provider request failed: 400 bad").class, "provider_error");
  });
  it("prefers ACP's own reset time over the hint in the message", () => {
    const limited = failure(-32003, "429 retry-after-ms=60000", {
      resetsAt: "2099-10-09T09:00:00Z",
    });
    assert.equal(limited.class, "usage_limit");
    assert.equal(limited.resetAt, "2099-10-09T09:00:00.000Z");
  });
});

describe("ompOutageRetryAt", () => {
  const now = Date.parse("2026-12-18T06:53:00.000Z");
  const failed = "Internal error: Provider request failed: ";
  it.each([
    "Our servers are currently overloaded. Please try again later. (server_is_overloaded)",
    "503 circuit breaker is open - provider codex temporarily unavailable (type=provider_error)",
    "Error Code stream_incomplete: provider stream ended before completion",
  ])("recognizes an outage: %s", (reason) => {
    assert.isNull(ompOutageRetryAt(`${failed}${reason}`, now));
  });
  it("keeps the provider's own retry time", () => {
    assert.equal(
      ompOutageRetryAt(
        `${failed}503 Our servers are currently overloaded. (type=provider_error param=server_is_overloaded) retry-after-ms=213000`,
        now,
      ),
      "2026-12-18T06:56:33.000Z",
    );
  });
  it.each([
    "404 unsupported model: gpt-6.3-astra (type=not_found_error param=model_not_found)",
    "429 The usage limit has been reached (type=rate_limit_error) retry-after-ms=7666000",
    "400 invalid request: the text says server_is_overloaded",
  ])("leaves other failures alone: %s", (reason) => {
    assert.isUndefined(ompOutageRetryAt(`${failed}${reason}`, now));
  });
});

describe("omitsOmpToolRow", () => {
  const call = (name: string, text?: string): AcpToolCallState => ({
    toolCallId: name,
    data: {
      name,
      ...(text === undefined ? {} : { rawOutput: { content: [{ type: "text", text }] } }),
    },
  });
  it("hides todo updates and waits that brought nothing back", () => {
    assert.isTrue(omitsOmpToolRow(call("todo"), true));
    assert.isTrue(omitsOmpToolRow(call("wait"), true));
    assert.isTrue(omitsOmpToolRow(call("wait", "## Still Running (1)\n\n- `bg_6` [bash]"), true));
  });
  it("keeps a wait that delivers a job's output", () => {
    const text = "## Completed (1)\n\n### bg_10 [bash] — failed\n```\nerror\n```";
    assert.isFalse(omitsOmpToolRow(call("wait", text), true));
  });
  it("keeps every wait when the bridge does not report jobs", () => {
    assert.isFalse(omitsOmpToolRow(call("wait"), false));
  });
});

const taskCall = (
  toolCallId: string,
  data: { readonly rawInput: unknown; readonly rawOutput?: unknown },
  status?: AcpToolCallState["status"],
): AcpToolCallState => ({
  toolCallId,
  ...(status === undefined ? {} : { status }),
  data: { name: "task", ...data },
});

describe("extractOmpSubagentUpdates", () => {
  it("maps each batch child to its own card from rawInput and progress", () => {
    const rawInput = {
      context: "Shared brief.",
      tasks: [
        { name: "Alpha", agent: "task", task: "Do A." },
        { name: "Beta", agent: "task", task: "Do B." },
        { name: "Gamma", agent: "task", task: "Do C." },
      ],
    };
    // Before omp reports progress, cards exist with no agent link yet.
    assert.deepEqual(
      extractOmpSubagentUpdates(taskCall("call-1", { rawInput }, "pending"), true)?.map(
        (update) => [update.nativeTaskId, update.childSessionId, update.title, update.status],
      ),
      [
        ["call-1:0", null, "Alpha", "pending"],
        ["call-1:1", null, "Beta", "pending"],
        ["call-1:2", null, "Gamma", "pending"],
      ],
    );

    const updates = extractOmpSubagentUpdates(
      taskCall(
        "call-1",
        {
          rawInput,
          rawOutput: {
            details: {
              async: { state: "running", jobId: "Alpha", type: "task" },
              progress: [
                { index: 0, id: "Alpha", status: "running", resolvedModel: "anthropic/haiku" },
                { index: 1, id: "Beta", status: "completed" },
                { index: 2, id: "Gamma", status: "aborted" },
              ],
              results: [
                { index: 1, id: "Beta", exitCode: 0, output: "BETA" },
                { index: 2, id: "Gamma", exitCode: 1, aborted: true, output: "" },
              ],
            },
          },
        },
        // omp marks the async call completed while its children still run.
        "completed",
      ),
      true,
    );
    assert.deepEqual(
      updates?.map((update) => ({
        id: update.nativeTaskId,
        child: update.childSessionId,
        prompt: update.prompt,
        model: update.model,
        status: update.status,
        result: update.result,
        stoppable: update.stoppable,
      })),
      [
        {
          id: "call-1:0",
          child: "omp:Alpha",
          prompt: "Shared brief.\n\nDo A.",
          model: "anthropic/haiku",
          status: "running",
          result: null,
          stoppable: true,
        },
        {
          id: "call-1:1",
          child: "omp:Beta",
          prompt: "Shared brief.\n\nDo B.",
          model: null,
          status: "completed",
          result: "BETA",
          stoppable: false,
        },
        {
          id: "call-1:2",
          child: "omp:Gamma",
          prompt: "Shared brief.\n\nDo C.",
          model: null,
          status: "cancelled",
          result: "",
          stoppable: false,
        },
      ],
    );
  });

  it("gives a resumed agent a new card and offers Stop only with the bridge", () => {
    const resumed = (toolCallId: string, bridged: boolean) =>
      extractOmpSubagentUpdates(
        taskCall(toolCallId, {
          rawInput: { agent: "task", task: "Continue." },
          rawOutput: { details: { progress: [{ index: 0, id: "Alpha", status: "running" }] } },
        }),
        bridged,
      )?.[0];
    const first = resumed("call-1", true);
    const second = resumed("call-2", false);
    assert.equal(first?.childSessionId, second?.childSessionId);
    assert.notEqual(first?.nativeTaskId, second?.nativeTaskId);
    assert.isTrue(first?.stoppable);
    assert.isFalse(second?.stoppable);
    assert.isUndefined(
      extractOmpSubagentUpdates(
        { toolCallId: "bash-1", data: { name: "bash", rawInput: { task: "ls" } } },
        true,
      ),
    );
  });
});

describe("omp Fast mode over the bridge", () => {
  const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
  const decode = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ id: Schema.Number, enabled: Schema.optional(Schema.Boolean) }),
    ),
  );
  const modelOption = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "anthropic/opus",
    options: [{ value: "anthropic/opus", name: "Opus" }],
  } satisfies AcpSchema.SessionConfigOption;

  const attachFast = Effect.fnUntraced(function* (
    native: ReadonlyArray<AcpSchema.SessionConfigOption>,
  ) {
    const omp = { fast: true };
    const launch = yield* makeOmpBridgeHost().launch(
      yield* FileSystem.FileSystem,
      yield* Path.Path,
    )({ command: "omp", args: ["acp"] });
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => NodeNet.createConnection(launch.spawn.env!.T3_OMP_BRIDGE_SOCKET!)),
      (open) => Effect.sync(() => open.destroy()),
    );
    socket.setEncoding("utf8");
    const connected = Effect.callback<void>((resume) => {
      socket.once("connect", () => resume(Effect.void));
    });
    socket.on("data", (chunk: string) => {
      for (const line of chunk.trim().split("\n")) {
        const request = decode(line);
        if (request.enabled !== undefined) omp.fast = request.enabled;
        socket.write(
          `${encode({ t: "fast", id: request.id, supported: true, enabled: omp.fast })}\n`,
        );
      }
    });
    yield* connected;
    const runtime = launch.attach({
      getConfigOptions: Effect.succeed(native),
      setConfigOption: () => Effect.succeed({ configOptions: native }),
    } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]);
    return { omp, runtime };
  });

  it.effect("turns a saved Fast off unless the selection asks for it", () =>
    Effect.gen(function* () {
      const { omp, runtime } = yield* attachFast([modelOption]);
      assert.deepEqual(
        (yield* runtime.getConfigOptions).map((option) => [option.id, option.currentValue]),
        [
          ["model", "anthropic/opus"],
          ["fastMode", false],
        ],
      );
      // Mobile leaves `fastMode` out when it is off, so only the model is written.
      yield* runtime.setConfigOption("model", "anthropic/opus");
      assert.isFalse(omp.fast);
      yield* runtime.setConfigOption("fastMode", true);
      assert.isTrue(omp.fast);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("steps aside once omp offers its own Fast option", () =>
    Effect.gen(function* () {
      const native = [
        modelOption,
        { id: "fast", name: "Fast mode", type: "boolean", currentValue: true },
      ] satisfies ReadonlyArray<AcpSchema.SessionConfigOption>;
      const { omp, runtime } = yield* attachFast(native);
      assert.deepEqual(yield* runtime.getConfigOptions, native);
      yield* runtime.setConfigOption("model", "anthropic/opus");
      assert.isTrue(omp.fast);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("omp rewind over the bridge", () => {
  const Request = Schema.Struct({
    id: Schema.Number,
    session: Schema.String,
    before: Schema.String,
  });
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Request));
  // regression: a fork leaves the process's first session open, and its refusal arrived first.
  it.effect("rewinds the named session when another open session refuses first", () =>
    Effect.gen(function* () {
      const host = makeOmpBridgeHost();
      const launch = yield* host.launch(
        yield* FileSystem.FileSystem,
        yield* Path.Path,
      )({ command: "omp", args: ["acp"] });
      const open = Effect.acquireRelease(
        Effect.callback<NodeNet.Socket>((resume) => {
          const socket = NodeNet.createConnection(launch.spawn.env!.T3_OMP_BRIDGE_SOCKET!);
          socket.setEncoding("utf8");
          socket.once("connect", () => resume(Effect.succeed(socket)));
        }),
        (socket) => Effect.sync(() => socket.destroy()),
      );
      const forked = yield* open;
      const first = yield* open;
      let request: typeof Request.Type | undefined;
      first.on("data", (line: string) => {
        request = decode(line);
        first.write(`{"t":"rewound","id":${request.id},"ok":false}\n`, () =>
          forked.write(
            `{"t":"rewound","id":${request!.id},"ok":${request!.session === "forked"}}\n`,
          ),
        );
      });
      const runtime = launch.attach({
        getConfigOptions: Effect.succeed([]),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]);
      const rewind = (sessionId: string) =>
        host.rewindSession({ runtime, sessionId, nativeTurnId: "prompt-4" });
      assert.isTrue(yield* rewind("forked"));
      assert.equal(request?.before, "prompt-4");
      assert.isFalse(yield* rewind("unknown"));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("omp subagent Stop over the bridge", () => {
  it.effect("cancels a queued child through the main agent's job and spares the other jobs", () =>
    Effect.gen(function* () {
      const connected = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const host = makeOmpBridgeHost({
        onHandled: () => Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
      });
      const launch = yield* host.launch(
        yield* FileSystem.FileSystem,
        yield* Path.Path,
      )({ command: "omp", args: ["acp"] });
      const runtime = launch.attach({
        getConfigOptions: Effect.succeed([]),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]);
      yield* host.registerExtensions({ runtime } as unknown as Parameters<
        typeof host.registerExtensions
      >[0]);

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.stubEnv("T3_OMP_BRIDGE_SOCKET", launch.spawn.env!.T3_OMP_BRIDGE_SOCKET!),
        ),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const extension = yield* Effect.promise(
        () => import(NodeURL.pathToFileURL(launch.spawn.args.at(-1)!).href),
      );
      const stopped: Array<string> = [];
      const session = {
        cancelAsyncJob: (id: string) => {
          stopped.push(id);
          Deferred.doneUnsafe(cancelled, Effect.void);
        },
      };
      const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
      extension.default({
        pi: { AgentRegistry: { global: () => ({ get: () => ({ session }) }) } },
        on: (name: string, handler: (event: unknown, ctx: unknown) => void) =>
          handlers.set(name, handler),
      });
      handlers.get("session_start")!(
        {},
        {
          agent: { id: "acp:main", parentId: null, kind: "main" },
          sessionManager: { getBranch: () => [] },
          setInterval: () => {},
          getAsyncJobSnapshot: () => ({
            running: [
              { id: "bg_1", type: "bash", label: "Gamma" },
              { id: "Gamma-2", type: "task", label: "Gamma" },
              { id: "Delta", type: "task", label: "Delta" },
            ],
            recent: [],
          }),
        },
      );
      yield* Deferred.await(connected);
      assert.isTrue(yield* host.stopSubagent({ runtime, childSessionId: "omp:Gamma" }));
      yield* Deferred.await(cancelled);
      assert.deepEqual(stopped, ["Gamma-2"]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("restoreFolderNames", () => {
  it("restores the thread's folder names and leaves every other secret hidden", () => {
    const names = { "$$7SYDKS32RNG1:L$$": "durableflow" };
    const update = {
      sessionUpdate: "tool_call_update",
      status: "completed",
      locations: [{ path: "/w/$$7SYDKS32RNG1:L$$/a.ts" }],
      content: [
        { type: "text", text: "cd /w/$$7SYDKS32RNG1:L$$ && login $$PROBEKEY_SIVT4HRPXAYE:M$$ $$" },
      ],
    };
    assert.deepEqual(restoreFolderNames(update, names), {
      ...update,
      locations: [{ path: "/w/durableflow/a.ts" }],
      content: [
        { type: "text", text: "cd /w/durableflow && login $$PROBEKEY_SIVT4HRPXAYE:M$$ $$" },
      ],
    });
    // Streaming updates without a placeholder are not copied.
    const plain = { content: [{ text: "echo $$" }] };
    assert.strictEqual(restoreFolderNames(plain, names), plain);
  });
});

describe("isOmpCommand", () => {
  it("recognizes omp and its wrappers by executable name", () => {
    assert.deepEqual(
      ["omp", "/usr/bin/omp", "/home/u/.local/bin/omp-devenv", "C:\\bin\\omp.exe", "omp.cmd"].map(
        isOmpCommand,
      ),
      [true, true, true, true, true],
    );
    assert.deepEqual(["opencode", "comp", "/bin/ompx", "pi"].map(isOmpCommand), [
      false,
      false,
      false,
      false,
    ]);
  });
});
