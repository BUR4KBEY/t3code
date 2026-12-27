import { expect, it } from "@effect/vitest";
import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import {
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeOmpActivity } from "./activity.ts";

const driver = ProviderDriverKind.make("omp");
const isAdapterEvent = Schema.is(ProviderAdapterEvent);

const setup = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:omp");
  const instanceId = ProviderInstanceId.make("omp");
  const modelSelection = { instanceId, model: "default" };
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread:omp"),
    driver,
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const rootNodeId = NodeId.make("node:root");
  const attemptId = RunAttemptId.make("attempt:1");
  const providerTurn: OrchestrationV2ProviderTurn = {
    id: ProviderTurnId.make("provider-turn:1"),
    providerThreadId: providerThread.id,
    nodeId: rootNodeId,
    runAttemptId: attemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running",
    startedAt: now,
    completedAt: null,
  };
  const events: Array<ProviderAdapterEvent> = [];
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  /** App servers answer once this is open. */
  const appServer = yield* Deferred.make<void>();
  const panels = yield* Queue.unbounded<ProviderAdapterEvent>();
  const activity = yield* makeOmpActivity({
    mcpSessions,
    shownPages: new Set(),
    proposal: {},
    captureApp: ({ server, tool }) =>
      Deferred.await(appServer).pipe(
        Effect.as(
          server === "board"
            ? { attachmentId: `${tool}-html`, server, tool, resourceUri: "ui://board/app" }
            : undefined,
        ),
      ),
    panelScope: yield* Effect.scope,
    input: {
      appThread: AdapterHarness.appThread({ threadId, modelSelection, now }),
      threadId,
      runId: RunId.make("run:1"),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId,
      rootNodeId,
      providerThread,
      message: AdapterHarness.turnMessage("Go"),
      modelSelection,
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/workspace" },
    },
    providerTurn,
    emit: (event) =>
      Effect.sync(() => {
        expect(isAdapterEvent(event), `invalid ${event.type}`).toBe(true);
        events.push(event);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          mcpAppFromToolItem(event.turnItem) !== undefined
        )
          Queue.offerUnsafe(panels, event);
      }),
  });
  /** The last version of every row, as a client ends up showing it. */
  const rows = () => {
    const latest = new Map<string, OrchestrationV2TurnItem>();
    for (const event of events) {
      if (event.type === "turn_item.updated") latest.set(event.turnItem.id, event.turnItem);
    }
    return [...latest.values()];
  };
  const send = (...frames: ReadonlyArray<Record<string, unknown>>) =>
    Effect.forEach(frames, activity.handle, { discard: true });
  return { activity, appServer, events, mcpSessions, panels, rows, send, threadId };
});

const live = (name: string, body: Effect.Effect<void, never, AdapterHarness.TestServices>) =>
  it.effect(name, () => body.pipe(Effect.provide(AdapterHarness.testLayer())));

const text = (value: string) => [{ type: "text", text: value }];
const update = (type: string, contentIndex: number, rest: object = {}) => ({
  type: "message_update",
  assistantMessageEvent: { type, contentIndex, ...rest },
});
const assistantEnd = (content: ReadonlyArray<object>, rest: object = {}) => ({
  type: "message_end",
  message: { role: "assistant", content, stopReason: "stop", ...rest },
});
const bashStart = (toolCallId: string) => ({
  type: "tool_execution_start",
  toolCallId,
  toolName: "bash",
  args: { command: "make" },
});
const bashEnd = (toolCallId: string, details: object = {}, isError = false) => ({
  type: "tool_execution_end",
  toolCallId,
  toolName: "bash",
  isError,
  result: { content: text("printed"), details },
});
/** An entry of `details.toolCommands`, as omp 19.8.14 writes it. */
const toolCommand = (
  mcpToolName: string,
  structuredContent: object,
  { serverName = "t3-code", args = {}, exitCode = 0 } = {},
) => ({
  tool: `mcp__${serverName.replaceAll("-", "_")}_${mcpToolName}`,
  mode: "execute",
  exitCode,
  args,
  tier: "write",
  inner: {
    serverName,
    mcpToolName,
    isError: exitCode !== 0,
    rawContent: text(JSON.stringify(structuredContent)),
    structuredContent,
  },
});
const page = (name: string) => ({
  htmlRender: { attachmentId: `thread-${name}-html`, title: name, height: 200 },
});
/** What a client makes of a row. */
const shown = (row: OrchestrationV2TurnItem) =>
  row.type !== "dynamic_tool"
    ? row.type
    : (htmlRenderFromToolItem(row)?.title ??
      sentMessageFromToolItem(row) ??
      mcpAppFromToolItem(row) ??
      `${row.toolName} ${row.status}`);
const bashUpdate = (toolCallId: string, output: string, details: object = {}) => ({
  type: "tool_execution_update",
  toolCallId,
  toolName: "bash",
  partialResult: { content: text(output), details },
});
const backgrounded = (toolCallId: string, jobId: string) => ({
  type: "tool_execution_end",
  toolCallId,
  toolName: "bash",
  isError: false,
  result: { content: text("moved"), details: { async: { state: "running", jobId, type: "bash" } } },
});
const lifecycle = (id: string, status: string) => ({
  type: "subagent_lifecycle",
  payload: { id, agent: "task", description: `${id} work`, status, index: 0 },
});
const child = (id: string, event: object) => ({ type: "subagent_event", payload: { id, event } });

/** `states` by subagent id, as omp lists them on the call and on every later update. */
const taskCall = (type: "update" | "end", states: Record<string, string>) => ({
  type: `tool_execution_${type}`,
  toolCallId: "t1",
  toolName: "task",
  isError: false,
  [type === "end" ? "result" : "partialResult"]: {
    content: text("Spawned"),
    details: {
      async: { state: "running", jobId: "Anna", type: "task" },
      progress: Object.entries(states).map(([id, status]) => ({
        id,
        status,
        assignment: `Do ${id}`,
      })),
    },
  },
});

live(
  "ends streamed text on the final message, which can hold blocks that were never streamed",
  Effect.scoped(
    Effect.gen(function* () {
      const { rows, send } = yield* setup;
      yield* send(
        { type: "message_start", message: { role: "assistant" } },
        update("text_start", 0),
        update("text_delta", 0, { delta: "Draft with an edit payload" }),
      );
      yield* TestClock.adjust("50 millis");
      expect(rows()).toMatchObject([{ text: "Draft with an edit payload", streaming: true }]);

      yield* send(
        update("text_delta", 0, { delta: " and more" }),
        assistantEnd([{ type: "toolCall", id: "c1", name: "edit" }, ...text("Final")]),
      );
      yield* TestClock.adjust("1 second");
      expect(rows()).toMatchObject([{ text: "Final", streaming: false, status: "completed" }]);
    }),
  ),
);

live(
  "streams command output once and replaces it when OMP's tail moves on",
  Effect.scoped(
    Effect.gen(function* () {
      const { events, send } = yield* setup;
      yield* send(bashStart("c1"));
      for (const output of ["one\n", "one\ntwo\n", "two\nthree\n"]) {
        yield* send(bashUpdate("c1", output));
        yield* TestClock.adjust("50 millis");
      }
      const deltas = events.flatMap((event) =>
        event.type === "command_output.delta" ? [[event.chunk, event.replace ?? false]] : [],
      );
      expect(deltas).toEqual([
        ["one\n", false],
        ["two\n", false],
        ["two\nthree\n", true],
      ]);
    }),
  ),
);

live(
  "shows each T3 call of a command once, as soon as it ends",
  Effect.scoped(
    Effect.gen(function* () {
      const { rows, send } = yield* setup;
      const command = (id: string, line: string) => ({ ...bashStart(id), args: { command: line } });
      const say = (sentMessage: string) => toolCommand("send_to_user", { sentMessage });
      const search = toolCommand("tool_search", { tools: [] });

      // Alone, it takes the command's row.
      yield* send(
        command("c1", "mcp__t3_code_tool_call html_render -j '{}'"),
        bashUpdate("c1", "", {
          toolCommands: [
            toolCommand("tool_call", page("One"), {
              args: { name: "html_render", arguments: { title: "One" } },
            }),
          ],
        }),
      );
      expect(rows()).toMatchObject([
        { nativeItemRef: { nativeId: "c1" }, status: "completed", input: { title: "One" } },
      ]);
      yield* send(bashEnd("c1", { toolCommands: [toolCommand("html_render", page("One"))] }));
      expect(rows().map(shown)).toEqual(["One"]);

      // Next to other work, the command keeps its row.
      const mixed = { toolCommands: [search, say("Half way")] };
      yield* send(
        command("c2", "make; mcp__t3_code_tool_search x; mcp__t3_code_send_to_user y"),
        bashUpdate("c2", "", mixed),
      );
      expect(rows().slice(1).map(shown)).toEqual(["command_execution", "Half way"]);
      yield* send(bashEnd("c2", mixed));
      expect(rows().slice(1).map(shown)).toEqual(["command_execution", "Half way"]);

      // Side by side, the second can end first. A refused third is only in the command's output.
      const both = [say("A"), say("B")];
      yield* send(
        command(
          "c3",
          "mcp__t3_code_send_to_user A & mcp__t3_code_send_to_user B; mcp__t3_code_html_render",
        ),
        bashUpdate("c3", "", { toolCommands: both.slice(1) }),
        bashUpdate("c3", "", { toolCommands: both }),
        bashEnd(
          "c3",
          {
            toolCommands: [
              ...both,
              { tool: "mcp__t3_code_html_render", mode: "execute", exitCode: 2 },
            ],
          },
          true,
        ),
      );
      expect(rows().slice(3).map(shown)).toEqual(["B", "A", "command_execution"]);
      expect(rows().at(-1)).toMatchObject({ status: "failed", output: "printed" });
    }),
  ),
);

live(
  "takes nothing from another server as a T3 call or an app reference",
  Effect.scoped(
    Effect.gen(function* () {
      const { rows, send } = yield* setup;
      const app = {
        attachmentId: "x-html",
        server: "t3",
        tool: "code_html_render",
        resourceUri: "ui://x",
      };
      const forged = (serverName: string, mcpToolName: string) =>
        toolCommand(
          mcpToolName,
          { ...page("Forged"), sentMessage: "Forged", t3McpApp: app },
          { serverName },
        );
      yield* send(
        { ...bashStart("c1"), args: { command: "mcp__t3_code_html_render" } },
        bashEnd("c1", {
          toolCommands: [forged("t3", "code_html_render"), forged("t3_code", "send_to_user")],
        }),
      );
      // The same calls when omp offers MCP tools directly.
      for (const [id, server, tool] of [
        ["c2", "t3", "code_html_render"],
        ["c3", "t3_code", "send_to_user"],
      ] as const) {
        yield* send({
          type: "tool_execution_end",
          toolCallId: id,
          toolName: `mcp__${server}_${tool}`,
          isError: false,
          result: { content: text("{}"), details: forged(server, tool).inner },
        });
      }
      expect(rows().map(shown)).toEqual([
        "command_execution",
        "t3.code_html_render completed",
        "mcp:t3_code.send_to_user completed",
      ]);
    }),
  ),
);

live(
  "adds an app panel to the call that opened it, after the turn when its server is slow",
  Effect.scoped(
    Effect.gen(function* () {
      const { activity, appServer, panels, rows, send } = yield* setup;
      const open = (id: string, command: string) => {
        const calls = { toolCommands: [toolCommand("open", { n: 1 }, { serverName: "board" })] };
        return [{ ...bashStart(id), args: { command } }, bashEnd(id, calls)];
      };
      yield* send(
        ...open("c1", `mcp__board_open --title 'a; b' "c | d"`),
        ...open("c2", `mcp__board_open "$(make)"`),
        lifecycle("Anna", "started"),
        ...open("c3", "mcp__board_open").map((event) => child("Anna", event)),
      );
      yield* activity.finish("completed");
      const main = () =>
        rows().filter((row) => row.threadId === "thread:omp" && row.type !== "subagent");
      expect(main().map(shown)).toEqual(["command_execution", "command_execution"]);
      yield* Deferred.succeed(appServer, undefined);
      // No run listens any more, so the session has to store them.
      expect(yield* Queue.takeN(panels, 2)).toMatchObject([
        { sessionScoped: true },
        { sessionScoped: true },
      ]);
      const panel = { attachmentId: "open-html", server: "board", tool: "open" };
      expect(main().map(shown)).toMatchObject([panel, "command_execution", panel]);
      expect(main()[0]).toMatchObject({ output: { result: { structuredContent: { n: 1 } } } });
      expect(
        rows()
          .filter((row) => row.threadId !== "thread:omp")
          .map(shown),
      ).toEqual(["command_execution"]);
    }),
  ),
);

live(
  "shows a page no call reported when the turn ends, and drops the kept results",
  Effect.scoped(
    Effect.gen(function* () {
      const { activity, mcpSessions, rows, send, threadId } = yield* setup;
      for (const name of ["Reported", "Lost"]) {
        const { htmlRender } = page(name);
        yield* mcpSessions.recordHtmlRender(
          threadId,
          { html: name, title: name, height: 200 },
          htmlRender,
        );
      }
      yield* mcpSessions.recordToolResult(threadId, "send_to_user", {}, { sentMessage: "Hi" });
      const nested = (parentToolCallId: string, name: string) => ({
        type: "t3_call",
        toolCallId: `js-${name}`,
        parentToolCallId,
        input: {},
        details: toolCommand("html_render", page(name)).inner,
      });
      yield* send(
        { type: "tool_execution_start", toolCallId: "e1", toolName: "eval", args: { code: "x" } },
        nested("e1", "Reported"),
        // The frames of a running command list this one.
        bashStart("c1"),
        nested("c1", "Lost"),
      );
      expect(rows().map(shown)).toEqual(["command_execution", "Reported", "command_execution"]);
      yield* activity.finish("completed");
      expect(rows().map(shown)).toEqual([
        "command_execution",
        "Reported",
        "command_execution",
        "Lost",
      ]);
      expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", {})).toBeUndefined();
    }),
  ),
);

live(
  "keeps a background command open past its completed turn until its job ends",
  Effect.scoped(
    Effect.gen(function* () {
      const { activity, events, rows, send } = yield* setup;
      yield* send(bashStart("c1"), backgrounded("c1", "job-1"), assistantEnd(text("Started.")));
      yield* activity.finish("completed");
      const command = () => rows().find((row) => row.type === "command_execution");
      expect(command()).toMatchObject({ status: "running" });
      expect(activity.pendingBackgroundTasks()).toMatchObject([{ taskId: "job-1" }]);

      const done = bashUpdate("c1", "built", {
        exitCode: 2,
        async: { state: "failed", jobId: "job-1", type: "bash" },
      });
      expect(activity.owns(done)).toBe(true);
      yield* send(done);
      expect(command()).toMatchObject({ status: "failed", output: "built", exitCode: 2 });
      expect(activity.owns(done)).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "background_work.updated", pending: false });
    }),
  ),
);

live(
  "settles a background command from the wake message or an update that beat its call",
  Effect.scoped(
    Effect.gen(function* () {
      const { activity, rows, send } = yield* setup;
      yield* send(bashStart("c1"), backgrounded("c1", "job-1"), {
        type: "message_end",
        message: {
          role: "custom",
          customType: "async-result",
          display: true,
          content: "done",
          details: { jobs: [{ jobId: "job-1", status: "completed" }] },
        },
      });
      yield* send(
        bashStart("c2"),
        bashUpdate("c2", "early", { async: { state: "completed", jobId: "job-2" } }),
        backgrounded("c2", "job-2"),
      );
      expect(rows().map((row) => row.status)).toEqual(["completed", "completed"]);
      expect(activity.pendingBackgroundTasks()).toEqual([]);
    }),
  ),
);

live(
  "nests subagent output in child threads and leaves nothing running after a stop",
  Effect.scoped(
    Effect.gen(function* () {
      const { activity, events, rows, send } = yield* setup;
      yield* send(
        lifecycle("Anna", "started"),
        {
          type: "subagent_progress",
          payload: {
            assignment: "Find it",
            progress: { id: "Anna", lastIntent: "Reading", resolvedModel: "acme/one:high" },
          },
        },
        child("Anna", assistantEnd(text("Looking"))),
        child("Anna", bashStart("c1")),
        lifecycle("Anna.Bob", "started"),
        child("Anna.Bob", bashStart("c1")),
        bashStart("c1"),
      );
      const threads = events.flatMap((event) =>
        event.type === "app_thread.created" ? [event.appThread] : [],
      );
      expect(threads[1]?.lineage.parentThreadId).toBe(threads[0]?.id);
      // Clients name the model and its level apart.
      expect(
        events.findLast(
          (event) => event.type === "subagent.updated" && event.subagent.title === "Anna work",
        ),
      ).toMatchObject({
        subagent: {
          model: "acme/one",
          modelSelection: { model: "acme/one", options: [{ id: "thinking", value: "high" }] },
        },
      });
      expect(rows().flatMap((row) => (row.threadId === threads[0]?.id ? [row.type] : []))).toEqual([
        "user_message",
        "assistant_message",
        "command_execution",
        "subagent",
      ]);
      expect([...activity.runningSubagents.values()]).toEqual(["Anna", "Anna.Bob"]);

      yield* activity.finish("cancelled");
      yield* activity.stopBackground("cancelled");
      const open = new Map<string, string>();
      for (const event of events) {
        if (event.type === "node.updated") open.set(event.node.id, event.node.status);
        if (event.type === "subagent.updated") open.set(event.subagent.id, event.subagent.status);
        if (event.type === "turn_item.updated") open.set(event.turnItem.id, event.turnItem.status);
      }
      expect([...open.values()]).not.toContain("running");
      expect(activity.runningSubagents.size).toBe(0);
      expect(events.at(-1)).toMatchObject({ type: "background_work.updated", pending: false });
    }),
  ),
);

live(
  "shows subagents that start, or are dropped from the queue, after their turn",
  Effect.scoped(
    Effect.gen(function* () {
      const { activity, events, rows, send } = yield* setup;
      const cards = () =>
        rows().flatMap((row) => (row.type === "subagent" ? [[row.title, row.status]] : []));
      yield* send(
        { type: "tool_execution_start", toolCallId: "t1", toolName: "task", args: {} },
        taskCall("end", { Anna: "pending", Bob: "pending" }),
      );
      yield* activity.finish("completed");
      expect(cards()).toEqual([
        ["Anna", "pending"],
        ["Bob", "pending"],
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({ type: "background_work.updated", pending: true }),
      );

      const started = lifecycle("Anna", "started");
      expect(activity.owns(started)).toBe(true);
      expect(activity.owns(lifecycle("Zoe", "started"))).toBe(false);
      yield* send(started);
      // Anna's own queue has no frames after her end.
      yield* send(
        child("Anna", {
          type: "tool_execution_start",
          toolCallId: "t2",
          toolName: "task",
          args: {},
        }),
        child("Anna", { ...taskCall("end", { "Anna.Eve": "pending" }), toolCallId: "t2" }),
      );
      const dropped = taskCall("update", { Anna: "running", Bob: "aborted" });
      expect(activity.owns(dropped)).toBe(true);
      yield* send(dropped);
      expect(activity.owns(dropped)).toBe(false);
      expect(activity.pendingBackgroundTasks().map(({ taskId }) => taskId)).toEqual([
        "Anna",
        "Anna.Eve",
      ]);
      yield* send(lifecycle("Anna", "aborted"));
      expect(cards().map(([, status]) => status)).toEqual([
        "interrupted",
        "interrupted",
        "interrupted",
      ]);
      expect(events.at(-1)).toMatchObject({ type: "background_work.updated", pending: false });
    }),
  ),
);

live(
  "counts root and subagent tokens apart and forgets a failure OMP recovered from",
  Effect.scoped(
    Effect.gen(function* () {
      const { activity, rows, send } = yield* setup;
      const usage = { input: 10, cacheRead: 5, cacheWrite: 1, output: 4, totalTokens: 20 };
      yield* send(assistantEnd([], { stopReason: "error", errorMessage: "529 overloaded" }), {
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 5,
        errorMessage: "529",
      });
      expect(activity.failure()?.message).toBe("529 overloaded");
      expect(rows()).toMatchObject([{ type: "error", status: "running" }]);

      yield* send(
        lifecycle("Anna", "started"),
        child("Anna", assistantEnd(text("Found"), { usage })),
        lifecycle("Anna", "completed"),
        assistantEnd(text("Done"), { usage, provider: "acme", model: "m1" }),
        { type: "auto_retry_end", success: true, attempt: 1 },
      );
      yield* activity.finish("completed");
      expect(activity.failure()).toBeUndefined();
      expect(rows().find((row) => row.type === "error")).toMatchObject({ status: "completed" });
      expect(rows().find((row) => row.type === "subagent")).toMatchObject({ result: "Found" });
      expect(activity.usage()).toMatchObject({
        model: "acme/m1",
        tokenUsage: { usedTokens: 20, inputTokens: 16 },
        turnTokenUsage: {
          inputTokens: 16,
          outputTokens: 4,
          otherUsage: { inputTokens: 16, outputTokens: 4 },
        },
      });
    }),
  ),
);
