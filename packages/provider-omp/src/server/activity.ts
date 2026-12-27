import type { NodeId, PlanId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AgentDevenv,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadTokenUsageSnapshot, TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type {
  ProviderAdapterEvent,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { MCP_APP_OUTPUT_KEY, type McpAppReference } from "@t3tools/shared/mcpApp";
import { parseT3ShellCommand } from "@t3tools/shared/t3ShellCommand";
import { TERMINAL_OUTPUT_TAIL_CHARS } from "@t3tools/shared/terminalOutput";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  contentText,
  hasT3Result,
  isOmpProcessTool,
  ompMcpCall,
  ompMcpItem,
  ompShellCalls,
  ompTodoSteps,
  ompToolItem,
  T3_SERVER,
  type OmpItemBase,
  type OmpItemStatus,
  type OmpLaneIdentity,
  type OmpMcpCall,
  type OmpToolCall,
} from "./activityItems.ts";
import { splitThinkingLevel } from "./launch.ts";
import { field, num, str } from "./rpc.ts";

const encodeResult = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const FLUSH_INTERVAL = "50 millis";
const MAX_NOTICE_CHARS = 4_000;
const MAX_PROGRESS_CHARS = 200;
const USAGE_LIMIT_MESSAGE =
  /usage.?limit|rate.?limit|quota|too many requests|(?:^|\bHTTP |\bstatus |\berror )429\b/iu;
/** Session news OMP can send between turns, which the last turn then shows. */
const LATE_FRAMES: ReadonlySet<unknown> = new Set([
  "command_output",
  "notice",
  "extension_error",
  "auto_compaction_start",
  "auto_compaction_end",
  "manual_compaction_start",
  "manual_compaction_end",
  "t3_call",
]);
// These have rows of their own: the todo list, the question card and the subagents. A `wait` gets
// one only for the results it brings.
const TOOLS_WITH_NATIVE_ROWS: ReadonlySet<string> = new Set(["todo", "ask", "task", "wait"]);
/** omp's instructions to the model. What the user wrote or did already has its own row. */
const MODEL_FACING_MESSAGES: ReadonlySet<unknown> = new Set([
  "skill-prompt",
  "async-notify",
  "irc:incoming",
  "lsp-late-diagnostic",
]);
/** One MCP tool called as a shell command, without anything around it. */
const SINGLE_MCP_COMMAND =
  /^mcp__\w+(?:[ \t]|\\[^]|'[^']*'|"(?:[^"\\$`]|\\[^]|\$(?!\())*"|\$(?!\()|[^\s'"\\|&;<>()$`])*$/u;
/** The other automatic actions only trim tool output, and the conversation stays. */
const HISTORY_REPLACING_COMPACTIONS: ReadonlySet<string> = new Set([
  "context-full",
  "handoff",
  "remote",
  "smolscan",
  "snapcompact",
]);
/** Only automatic compactions name their action. */
const replacesHistory = (event: unknown) =>
  HISTORY_REPLACING_COMPACTIONS.has(str(event, "action") ?? "context-full");

type Ended = Exclude<OmpItemStatus, "running">;

/** A model error, in the fields `prompt_result` uses for one. */
interface ModelError {
  readonly message: string;
  readonly httpStatus: number | undefined;
}

interface Segment {
  readonly kind: "text" | "thinking";
  readonly index: number;
  readonly key: string;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  text: string;
  published: boolean;
  closed: boolean;
}

interface Tool extends OmpToolCall {
  readonly callId: string;
  readonly key: string;
  readonly itemId: TurnItemId;
  readonly nodeId: NodeId;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  live: string;
  /** The part of `live` that viewers already hold. */
  sent: string;
  jobId?: string;
  /** A background job can end before OMP reports that its call moved there. */
  early?: { readonly status: Ended; readonly result: unknown };
  /** The T3 calls of this command that were handled, one key each. */
  calls: ReadonlyArray<string>;
  /** Set once a T3 call's own row took the place of the command's. */
  replaced?: { failed: boolean };
}

interface Retry {
  readonly startedAt: DateTime.Utc;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry: OrchestrationV2ProviderRetry;
}

interface Lane extends OmpLaneIdentity {
  /** Prefixes native ids, which OMP can repeat across turns and processes. */
  readonly key: string;
  readonly ordinalBase: number;
  readonly ordinals: Map<string, number>;
  readonly segments: Map<string, Segment>;
  readonly tools: Map<string, Tool>;
  /** Calls that returned while their process runs on. */
  readonly jobs: Map<string, Tool>;
  messages: number;
  rows: number;
  lastMessage: string | null;
  failure: ModelError | undefined;
  compaction?: { readonly key: string; readonly startedAt: DateTime.Utc } | undefined;
  retry?: Retry | undefined;
  todo?: { readonly planId: PlanId; readonly startedAt: DateTime.Utc };
}

interface Agent {
  readonly id: string;
  readonly nodeId: NodeId;
  readonly childThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly ordinal: number;
  readonly parent: Lane;
  readonly lane: Lane;
  readonly callId: string | undefined;
  title: string;
  /** While it is queued, since when. Clients offer Stop only for a subagent that has one. */
  startedAt: DateTime.Utc;
  prompt: string;
  model: string | null;
  progress: string | undefined;
  /** `pending` while it waits for one of omp's subagent slots. */
  status: OmpItemStatus | "pending";
  result: string | null;
  completedAt: DateTime.Utc | null;
}

const makeLane = (
  input: OmpLaneIdentity & Pick<Lane, "key" | "ordinalBase">,
  ordinals: Lane["ordinals"] = new Map(),
): Lane => ({
  ...input,
  ordinals,
  segments: new Map(),
  tools: new Map(),
  jobs: new Map(),
  messages: 0,
  rows: 0,
  lastMessage: null,
  failure: undefined,
});

function laneOrdinal(lane: Lane, id: string): number {
  const existing = lane.ordinals.get(id);
  if (existing !== undefined) return existing;
  const ordinal = lane.ordinalBase + lane.ordinals.size + 1;
  lane.ordinals.set(id, ordinal);
  return ordinal;
}

const count = (value: unknown, key: string) => Math.max(0, Math.trunc(num(value, key) ?? 0));

const jobStatus = (state: string | undefined): Ended | undefined =>
  state === "completed" || state === "failed" || state === "cancelled" ? state : undefined;

const asyncJobs = (event: unknown): ReadonlyArray<unknown> => {
  const message = field(event, "message");
  if (str(message, "customType") !== "async-result") return [];
  const jobs = field(field(message, "details"), "jobs");
  return Array.isArray(jobs) ? jobs : [];
};

const parentAgentId = (id: string) => {
  const nested = id.lastIndexOf(".");
  return nested < 0 ? undefined : id.slice(0, nested);
};

/** The OMP agent a `subagent_*` frame is about. */
const frameAgentId = (event: Record<string, unknown>) => {
  const payload = event["payload"];
  switch (event["type"]) {
    case "subagent_progress":
      return str(field(payload, "progress"), "id");
    case "subagent_lifecycle":
    case "subagent_event":
      return str(payload, "id");
    case "t3_call":
      return str(event, "agent");
    default:
      return undefined;
  }
};

const failureFor = (message: string, retryable: boolean) =>
  makeProviderFailure({
    message,
    class: USAGE_LIMIT_MESSAGE.test(message) ? "usage_limit" : "provider_error",
    retryable,
  });

export interface OmpActivity {
  readonly handle: (event: Record<string, unknown>) => Effect.Effect<void>;
  /** Ends the turn's own rows. Its background jobs and subagents run on. */
  readonly finish: (status: "completed" | "failed" | "cancelled") => Effect.Effect<void>;
  /** Ends whatever a finished turn left running. */
  readonly stopBackground: (status: "cancelled" | "interrupted") => Effect.Effect<void>;
  /** Whether a frame is about something this finished turn still has running. */
  readonly owns: (event: Record<string, unknown>) => boolean;
  /** Adds omp's own measure of the root context to `usage`. `compacted` replaces the last reply's. */
  readonly measureContext: (
    context: Pick<ThreadTokenUsageSnapshot, "usedTokens" | "maxTokens">,
    compacted: boolean,
  ) => Effect.Effect<void>;
  /** Stores a subagent's context and spend on its child thread. False when this turn has no such agent. */
  readonly reportAgentUsage: (
    id: string,
    contextUsage: ThreadTokenUsageSnapshot,
  ) => Effect.Effect<boolean>;
  /**
   * Named so it spreads into an `OrchestrationV2ProviderTurn`. Message frames carry no context
   * window, so `tokenUsage` has no `maxTokens` before `measureContext`.
   */
  readonly usage: () => Pick<
    OrchestrationV2ProviderTurn,
    "tokenUsage" | "turnTokenUsage" | "model"
  >;
  /** The root agent's last model error, unless it has since recovered. */
  readonly failure: () => ModelError | undefined;
  /** Shows a plan the agent proposes, in place of the one before it. */
  readonly showPlan: (nativeId: string, markdown: string) => Effect.Effect<void>;
  /** The node of a call the root agent has open. */
  readonly toolNode: (toolCallId: string | undefined) => NodeId | undefined;
  /** The root turn's row order, shared with rows the caller emits itself. */
  readonly ordinal: (nativeItemId: string) => number;
  readonly pendingBackgroundTasks: () => ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  /** T3 subagent id to OMP agent id, for `cancel_subagent` and `steer_subagent`. */
  readonly runningSubagents: ReadonlyMap<string, string>;
}

/**
 * Projects one OMP turn's frames into T3 rows. The caller owns the session, thread and turn records.
 *
 * A finished turn can leave background jobs and subagents running, so keep feeding it the frames
 * it `owns`, with its scope open, until they end. The last finished turn also takes the frames that
 * arrive between turns.
 */
export const makeOmpActivity = Effect.fn("makeOmpActivity")(function* (options: {
  readonly input: ProviderAdapterTurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  /** The devenv shell omp runs in, which its subagents share. */
  readonly agentDevenv?: OrchestrationV2AgentDevenv | null | undefined;
  /** Where T3's MCP server leaves the pages and results of the thread's calls. */
  readonly mcpSessions: Pick<
    McpProviderSessions.McpProviderSessions["Service"],
    "takeHtmlRender" | "takeHtmlRenders" | "clearToolResults"
  >;
  /** The pages this session already shows, shared by its turns. */
  readonly shownPages: Set<string>;
  /** The plan the user has not decided on yet, shared by the session's turns. */
  readonly proposal: {
    plan?: Extract<OrchestrationV2PlanArtifact, { kind: "proposed_plan" }> | undefined;
  };
  /** Saves the app panel of a tool that just ran, if it has one. */
  readonly captureApp: (
    call: Pick<OmpMcpCall, "server" | "tool">,
  ) => Effect.Effect<McpAppReference | undefined>;
  /** Outlives the turn, so that a slow server adds its panel later instead of holding the turn. */
  readonly panelScope: Scope.Scope;
  readonly emit: (event: ProviderAdapterEvent) => Effect.Effect<void>;
}) {
  const {
    agentDevenv,
    captureApp,
    emit,
    input,
    mcpSessions,
    panelScope,
    proposal,
    providerTurn,
    shownPages,
  } = options;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const scope = yield* Effect.scope;
  // Flushes run beside `handle`; a late one must not reopen a row that has just closed.
  const permit = yield* Semaphore.make(1);
  const driver = input.providerThread.driver;
  const providerInstanceId = input.modelSelection.instanceId;

  const root = makeLane({
    key: input.attemptId,
    threadId: input.threadId,
    runId: input.runId,
    rootNodeId: input.rootNodeId,
    providerThreadId: input.providerThread.id,
    providerTurnId: providerTurn.id,
    ordinalBase: input.providerTurnOrdinal * 100,
  });
  const agents = new Map<string, Agent>();
  const runningSubagents = new Map<string, string>();
  const dirtyText = new Map<Segment, Lane>();
  const dirtyTools = new Map<Tool, Lane>();
  const totals = {
    messages: 0,
    counted: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: undefined as number | undefined,
    otherInput: 0,
    otherOutput: 0,
  };
  const models = new Set<string>();
  let model: string | undefined;
  let tokenUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
  let localCommand = false;
  let flushScheduled = false;
  let announcedWork = false;
  let ended: "completed" | "failed" | "cancelled" | undefined;
  /** No run listens for the rows of a frame that arrives between turns. */
  let late = false;

  const derived = (nativeItemId: string) => ({ driver, nativeItemId });
  // Stable across turns, so an agent woken later continues in its own thread.
  const agentKey = (id: string) => `${input.providerThread.id}:agent:${id}`;
  const ref = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });

  const itemBase = (
    lane: Lane,
    row: {
      readonly key: string;
      readonly nativeId?: string;
      readonly ordinal: number;
      readonly startedAt: DateTime.Utc;
    },
    status: OmpItemStatus,
    now: DateTime.Utc,
  ): OmpItemBase & { readonly nodeId: NodeId } => ({
    id: ids.derive.turnItemFromProviderItem(derived(row.key)),
    threadId: lane.threadId,
    runId: lane.runId,
    nodeId: ids.derive.nodeFromProviderItem(derived(row.key)),
    providerThreadId: lane.providerThreadId,
    providerTurnId: lane.providerTurnId,
    nativeItemRef: ref(row.nativeId ?? row.key),
    parentItemId: null,
    ordinal: row.ordinal,
    status,
    title: null,
    startedAt: row.startedAt,
    completedAt: status === "running" ? null : now,
    updatedAt: now,
  });

  const emitItem = (turnItem: OrchestrationV2TurnItem) =>
    emit({
      type: "turn_item.updated",
      driver,
      turnItem,
      ...(late ? { sessionScoped: true } : {}),
    });

  const emitNode = (
    lane: Lane,
    base: Pick<OmpItemBase, "nativeItemRef" | "startedAt" | "completedAt"> & {
      readonly nodeId: NodeId;
      readonly status: Agent["status"];
    },
    kind: OrchestrationV2ExecutionNode["kind"],
  ) =>
    emit({
      type: "node.updated",
      driver,
      node: {
        id: base.nodeId,
        threadId: lane.threadId,
        runId: lane.runId,
        parentNodeId: lane.rootNodeId,
        rootNodeId: lane.rootNodeId,
        kind,
        status: base.status,
        countsForRun: false,
        providerThreadId: lane.providerThreadId,
        providerTurnId: lane.providerTurnId,
        nativeItemRef: base.nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: base.startedAt,
        completedAt: base.completedAt,
      },
    });

  // The helpers below run per provider frame, so they stay untraced.
  const writeText = Effect.fnUntraced(function* (lane: Lane, segment: Segment) {
    // Some providers send blank parts on tool steps. One already shown must still be replaced.
    if (!segment.published && segment.text.trim().length === 0) return;
    const now = yield* DateTime.now;
    const { closed, text } = segment;
    const status = closed ? "completed" : "running";
    const base = { ...itemBase(lane, segment, status, now), status } as const;
    if (closed || !segment.published) {
      yield* emitNode(lane, base, segment.kind === "text" ? "assistant_message" : "reasoning");
    }
    segment.published = true;
    if (segment.kind === "thinking") {
      return yield* emitItem({ ...base, type: "reasoning", text, streaming: !closed });
    }
    const messageId = ids.derive.messageFromProviderItem(derived(segment.key));
    yield* emit({
      type: "message.updated",
      driver,
      message: {
        createdBy: "agent",
        creationSource: "provider",
        id: messageId,
        threadId: lane.threadId,
        runId: lane.runId,
        nodeId: base.nodeId,
        role: "assistant",
        text,
        attachments: [],
        streaming: !closed,
        createdAt: segment.startedAt,
        updatedAt: now,
      },
    });
    yield* emitItem({ ...base, type: "assistant_message", messageId, text, streaming: !closed });
  });

  const writeLiveOutput = (lane: Lane, tool: Tool) =>
    Effect.suspend(() => {
      if (tool.live === tool.sent || tool.replaced !== undefined) return Effect.void;
      const appended = tool.live.startsWith(tool.sent);
      const chunk = appended ? tool.live.slice(tool.sent.length) : tool.live;
      tool.sent = tool.live;
      return emit({
        type: "command_output.delta",
        driver,
        threadId: lane.threadId,
        itemId: tool.itemId,
        chunk,
        ...(appended ? {} : { replace: true }),
      });
    });

  const flush = Effect.gen(function* () {
    flushScheduled = false;
    const text = [...dirtyText];
    const tools = [...dirtyTools];
    dirtyText.clear();
    dirtyTools.clear();
    for (const [segment, lane] of text) if (!segment.closed) yield* writeText(lane, segment);
    for (const [tool, lane] of tools) {
      if (lane.tools.get(tool.callId) === tool || lane.jobs.get(tool.callId) === tool) {
        yield* writeLiveOutput(lane, tool);
      }
    }
  });

  const scheduleFlush = Effect.suspend(() => {
    if (flushScheduled) return Effect.void;
    flushScheduled = true;
    return permit
      .withPermit(flush)
      .pipe(Effect.delay(FLUSH_INTERVAL), Effect.forkIn(scope), Effect.asVoid);
  });

  const openSegment = Effect.fnUntraced(function* (
    lane: Lane,
    kind: Segment["kind"],
    index: number,
    id = `${kind}:${index}`,
  ) {
    const existing = lane.segments.get(id);
    if (existing !== undefined) return existing;
    const key = `${lane.key}:m${lane.messages}:${id}`;
    const segment: Segment = {
      kind,
      index,
      key,
      ordinal: laneOrdinal(lane, key),
      startedAt: yield* DateTime.now,
      text: "",
      published: false,
      closed: false,
    };
    lane.segments.set(id, segment);
    return segment;
  });

  const closeSegment = (lane: Lane, segment: Segment, text: string) => {
    if (segment.closed && segment.text === text) return Effect.void;
    segment.text = text;
    segment.closed = true;
    return writeText(lane, segment);
  };

  const closeMessage = Effect.fnUntraced(function* (lane: Lane) {
    for (const segment of lane.segments.values()) {
      yield* closeSegment(lane, segment, segment.text);
    }
    lane.segments.clear();
    lane.messages += 1;
  });

  const emitNotice = Effect.fnUntraced(function* (
    lane: Lane,
    message: string,
    level: "info" | "warning" | "error" = "info",
  ) {
    if (message.trim().length === 0) return;
    const now = yield* DateTime.now;
    const key = `${lane.key}:notice:${lane.rows++}`;
    const bounded = graphemePrefix(message, MAX_NOTICE_CHARS);
    yield* emitItem({
      ...itemBase(lane, { key, ordinal: laneOrdinal(lane, key), startedAt: now }, "completed", now),
      nodeId: lane.rootNodeId,
      title: bounded,
      type: "system_notice",
      message: bounded,
      level,
    });
  });

  const writeRetry = Effect.fnUntraced(function* (lane: Lane, retry: Retry, status: OmpItemStatus) {
    const nativeId =
      lane === root ? `terminal-failure:${providerTurn.id}` : `${lane.key}:terminal-failure`;
    yield* emitItem({
      ...makeProviderRetryTurnItem({
        id: ids.derive.turnItemFromProviderItem(derived(nativeId)),
        driver,
        threadId: lane.threadId,
        runId: lane.runId,
        nodeId: lane.rootNodeId,
        providerThreadId: input.providerThread.id,
        providerTurnId: providerTurn.id,
        itemOrdinal: laneOrdinal(lane, nativeId),
        failure: retry.failure,
        retry: retry.retry,
        status,
        startedAt: retry.startedAt,
        updatedAt: yield* DateTime.now,
      }),
      providerThreadId: lane.providerThreadId,
      providerTurnId: lane.providerTurnId,
    });
  });

  const endRetry = (lane: Lane, status: Ended) => {
    const { retry } = lane;
    lane.retry = undefined;
    return retry === undefined ? Effect.void : writeRetry(lane, retry, status);
  };

  const writeCompaction = Effect.fnUntraced(function* (
    lane: Lane,
    compaction: NonNullable<Lane["compaction"]>,
    status: OmpItemStatus,
    title: string,
    details: { readonly summary?: string; readonly beforeTokenCount?: number } = {},
  ) {
    const base = itemBase(
      lane,
      { ...compaction, ordinal: laneOrdinal(lane, compaction.key) },
      status,
      yield* DateTime.now,
    );
    yield* emitItem({
      ...base,
      nodeId: lane.rootNodeId,
      title,
      type: "compaction",
      driver,
      ...details,
    });
  });

  const startCompaction = Effect.fnUntraced(function* (lane: Lane) {
    if (lane.compaction !== undefined) {
      yield* writeCompaction(lane, lane.compaction, "cancelled", "Context compaction stopped");
    }
    const compaction = {
      key: `${lane.key}:compaction:${lane.rows++}`,
      startedAt: yield* DateTime.now,
    };
    lane.compaction = compaction;
    yield* writeCompaction(lane, compaction, "running", "Compacting context...");
  });

  const endCompaction = Effect.fnUntraced(function* (lane: Lane, event: unknown) {
    // An overflow error is recovered, not final, once OMP compacts and tries again.
    if (field(event, "willRetry") === true) lane.failure = undefined;
    if (!replacesHistory(event)) return;
    const compaction = lane.compaction ?? {
      key: `${lane.key}:compaction:${lane.rows++}`,
      startedAt: yield* DateTime.now,
    };
    lane.compaction = undefined;
    const result = field(event, "result");
    const error = str(event, "errorMessage");
    if (field(event, "aborted") === true) {
      return yield* writeCompaction(lane, compaction, "cancelled", "Context compaction stopped");
    }
    const summary = str(result, "summary") ?? error;
    const details = {
      ...(summary === undefined ? {} : { summary }),
      ...(num(result, "tokensBefore") === undefined
        ? {}
        : { beforeTokenCount: count(result, "tokensBefore") }),
    };
    if (field(event, "skipped") === true) {
      return yield* writeCompaction(
        lane,
        compaction,
        "cancelled",
        "Context compaction skipped",
        details,
      );
    }
    yield* error === undefined
      ? writeCompaction(lane, compaction, "completed", "Context compacted", details)
      : writeCompaction(lane, compaction, "failed", "Context compaction failed", details);
  });

  const writeTodos = Effect.fnUntraced(function* (lane: Lane, phases: ReadonlyArray<unknown>) {
    const steps = ompTodoSteps(phases);
    if (steps.length === 0 && lane.todo === undefined) return;
    const now = yield* DateTime.now;
    const todo = lane.todo ?? {
      planId: yield* ids.allocate
        .plan({
          threadId: lane.threadId,
          driver,
          ...(lane.runId === null ? {} : { runId: lane.runId }),
        })
        .pipe(Effect.orDie),
      startedAt: now,
    };
    lane.todo = todo;
    const key = `${lane.key}:todo`;
    const base = {
      ...itemBase(
        lane,
        { key, ordinal: laneOrdinal(lane, key), startedAt: todo.startedAt },
        "completed",
        now,
      ),
      status: "completed" as const,
    };
    yield* emitNode(lane, base, "todo_list");
    yield* emit({
      type: "plan.updated",
      driver,
      plan: {
        id: todo.planId,
        threadId: lane.threadId,
        runId: lane.runId,
        nodeId: base.nodeId,
        status: "active",
        kind: "todo_list",
        steps,
      },
    });
    yield* emitItem({ ...base, type: "todo_list", planId: todo.planId, steps });
  });

  const showPlan: OmpActivity["showPlan"] = Effect.fnUntraced(function* (nativeId, markdown) {
    const startedAt = yield* DateTime.now;
    const planId = yield* ids.allocate
      .plan({ threadId: root.threadId, runId: input.runId, driver })
      .pipe(Effect.orDie);
    const key = `${root.key}:plan:${nativeId}`;
    const base = {
      ...itemBase(
        root,
        { key, ordinal: laneOrdinal(root, key), startedAt },
        "completed",
        startedAt,
      ),
      status: "completed" as const,
    };
    if (proposal.plan)
      yield* emit({
        type: "plan.updated",
        driver,
        plan: { ...proposal.plan, status: "superseded" },
      });
    proposal.plan = {
      id: planId,
      threadId: root.threadId,
      runId: root.runId,
      nodeId: base.nodeId,
      status: "active",
      kind: "proposed_plan",
      markdown,
    };
    yield* emitNode(root, base, "plan");
    yield* emit({ type: "plan.updated", driver, plan: proposal.plan });
    yield* emitItem({ ...base, type: "proposed_plan", planId, markdown, streaming: false });
  });

  /** Claims the page a call published. False when the thread already shows it. */
  const claimPage = (call: OmpMcpCall) =>
    Effect.suspend(() => {
      const page =
        call.server === T3_SERVER
          ? htmlRenderFromToolItem({ toolName: `${T3_SERVER}.${call.tool}`, output: call.output })
          : undefined;
      if (page === undefined) return Effect.succeed(true);
      if (shownPages.has(page.attachmentId)) return Effect.succeed(false);
      shownPages.add(page.attachmentId);
      return mcpSessions.takeHtmlRender(input.threadId, {}, page).pipe(Effect.as(true));
    });

  /** A T3 call without a row of its own to take, below what ran it. */
  const writeExtraCall = Effect.fnUntraced(function* (lane: Lane, key: string, call: OmpMcpCall) {
    const now = yield* DateTime.now;
    const row = { key, ordinal: laneOrdinal(lane, key), startedAt: now };
    yield* emitItem(
      ompMcpItem(
        {
          ...itemBase(lane, row, call.failed ? "failed" : "completed", now),
          nodeId: lane.rootNodeId,
        },
        call,
      ),
    );
  });

  /** Shows a call in the row of the command that made it. */
  const writeOwnCall = Effect.fnUntraced(function* (lane: Lane, tool: Tool, call: OmpMcpCall) {
    tool.replaced = { failed: call.failed };
    const status = call.failed ? "failed" : "completed";
    const base = {
      ...itemBase(lane, { ...tool, nativeId: tool.callId }, status, yield* DateTime.now),
      status,
    } as const;
    if (!late) yield* emitNode(lane, base, "tool_call");
    yield* emitItem(ompMcpItem(base, call));
  });

  /**
   * Adds the panel of another server's tool once it is saved. As in Claude threads, a subagent's
   * calls get none.
   */
  const addPanel = Effect.fnUntraced(function* (
    lane: Lane,
    call: OmpMcpCall,
    write: (call: OmpMcpCall) => Effect.Effect<void>,
  ) {
    if (lane !== root || call.failed || call.server === T3_SERVER) return;
    const capture = captureApp(call).pipe(
      Effect.flatMap((app) =>
        app === undefined
          ? Effect.void
          : permit.withPermit(
              Effect.suspend(() => {
                late = ended !== undefined;
                return write({
                  ...call,
                  output: { [MCP_APP_OUTPUT_KEY]: app, result: call.result },
                });
              }).pipe(Effect.ensuring(Effect.sync(() => (late = false)))),
            ),
      ),
    );
    yield* Effect.forkIn(capture, panelScope);
  });

  /**
   * Shows the MCP calls a command has finished so far. Each update repeats all of them. In a command
   * that does nothing else the first call takes the command's row; next to other work only the calls
   * whose result has something to show get a row, since the command's row names the rest.
   */
  const writeShellCalls = Effect.fnUntraced(function* (lane: Lane, tool: Tool, result: unknown) {
    if (tool.name !== "bash") return;
    const calls = ompShellCalls(field(result, "details"));
    if (calls.length <= tool.calls.length) return;
    // Calls that run side by side do not end in the order omp lists them.
    const handled = [...tool.calls];
    const keys = calls.map((call) => encodeResult(call));
    tool.calls = keys;
    const command = str(tool.args, "command")?.trim() ?? "";
    const onlyT3 =
      parseT3ShellCommand(command)?.otherCount === 0 &&
      calls.every(({ server }) => server === T3_SERVER);
    for (const [index, call] of calls.entries()) {
      const known = handled.indexOf(keys[index]!);
      if (known >= 0) {
        handled.splice(known, 1);
        continue;
      }
      const key = `${tool.key}:call:${lane.rows++}`;
      if (call.server !== T3_SERVER) {
        laneOrdinal(lane, key);
        yield* addPanel(lane, call, (shown) =>
          SINGLE_MCP_COMMAND.test(command)
            ? writeOwnCall(lane, tool, shown)
            : writeExtraCall(lane, key, shown),
        );
        continue;
      }
      if (!onlyT3 && !hasT3Result(call)) continue;
      if (!(yield* claimPage(call))) continue;
      if (onlyT3 && tool.replaced === undefined) {
        yield* writeOwnCall(lane, tool, call);
        continue;
      }
      if (tool.replaced !== undefined) tool.replaced.failed ||= call.failed;
      yield* writeExtraCall(lane, key, call);
    }
  });

  const writeTool = Effect.fnUntraced(function* (
    lane: Lane,
    tool: Tool,
    status: OmpItemStatus,
    result?: unknown,
  ) {
    yield* writeShellCalls(lane, tool, result);
    let row = tool;
    if (tool.replaced !== undefined) {
      if (status === "running" || status === "completed" || tool.replaced.failed) return;
      // What went wrong is not in any of the calls' rows.
      const key = `${tool.key}:command`;
      row = { ...tool, key, ordinal: laneOrdinal(lane, key) };
    }
    const base = {
      ...itemBase(lane, { ...row, nativeId: tool.callId }, status, yield* DateTime.now),
      status,
    };
    yield* emitNode(lane, base, "tool_call");
    yield* emitItem(ompToolItem(base, tool, result));
    // omp can also be set to offer MCP tools as tools of their own.
    const call = ompMcpCall(field(result, "details"), tool.args, status !== "completed");
    if (call === undefined) return;
    yield* claimPage(call);
    yield* addPanel(lane, call, (shown) => emitItem(ompMcpItem(base, shown)));
  });

  /**
   * A T3 call that no other frame describes: one from an eval cell, or from a shell job that went on
   * after its command returned.
   */
  const writeNestedCall = Effect.fnUntraced(function* (lane: Lane, event: unknown) {
    const parent = str(event, "parentToolCallId") ?? "";
    const runs = lane.tools.get(parent) ?? lane.jobs.get(parent);
    // The updates of a running command list its calls.
    if (runs?.name === "bash") return;
    const call = ompMcpCall(field(event, "details"), field(event, "input"), false);
    if (call === undefined || !hasT3Result(call) || !(yield* claimPage(call))) return;
    yield* writeExtraCall(lane, `${lane.key}:call:${str(event, "toolCallId")}`, call);
  });

  /** Pages that no call's row claimed, such as one whose call was cut off. */
  const writeLeftoverPages = Effect.gen(function* () {
    for (const page of yield* mcpSessions.takeHtmlRenders(input.threadId)) {
      if (shownPages.has(page.attachmentId)) continue;
      shownPages.add(page.attachmentId);
      yield* writeExtraCall(root, `${root.key}:${HTML_RENDER_TOOL_NAME}:${page.attachmentId}`, {
        server: T3_SERVER,
        tool: HTML_RENDER_TOOL_NAME,
        input: {},
        output: { htmlRender: page },
        result: { content: [] },
        failed: false,
      });
    }
  });

  const openTool = Effect.fnUntraced(function* (lane: Lane, event: unknown, callId: string) {
    const existing = lane.tools.get(callId);
    if (existing !== undefined) return existing;
    const key = `${lane.key}:tool:${callId}`;
    const tool: Tool = {
      callId,
      key,
      name: str(event, "toolName")?.trim() || "tool",
      args: field(event, "args"),
      intent: str(event, "intent"),
      itemId: ids.derive.turnItemFromProviderItem(derived(key)),
      nodeId: ids.derive.nodeFromProviderItem(derived(key)),
      ordinal: laneOrdinal(lane, key),
      startedAt: yield* DateTime.now,
      live: "",
      sent: "",
      calls: [],
    };
    lane.tools.set(callId, tool);
    return tool;
  });

  const updateTool = (lane: Lane, event: unknown) =>
    Effect.suspend(() => {
      const callId = str(event, "toolCallId") ?? "";
      if (str(event, "toolName") === "task") {
        const details = field(field(event, "partialResult"), "details");
        return reportQueue(callId, details, lane.tools.has(callId));
      }
      const job = lane.jobs.get(callId);
      const tool = job ?? lane.tools.get(callId);
      if (tool === undefined || !isOmpProcessTool(tool.name)) return Effect.void;
      const result = field(event, "partialResult");
      const status = jobStatus(str(field(field(result, "details"), "async"), "state"));
      if (status !== undefined) {
        if (job === undefined) {
          tool.early = { status, result };
          return Effect.void;
        }
        lane.jobs.delete(callId);
        return writeTool(lane, tool, status, result);
      }
      tool.live = contentText(field(result, "content")).slice(-TERMINAL_OUTPUT_TAIL_CHARS);
      dirtyTools.set(tool, lane);
      return writeShellCalls(lane, tool, result).pipe(Effect.andThen(scheduleFlush));
    });

  const endTool = Effect.fnUntraced(function* (lane: Lane, event: unknown) {
    const callId = str(event, "toolCallId");
    if (callId === undefined) return;
    const tool = yield* openTool(lane, event, callId);
    lane.tools.delete(callId);
    const result = field(event, "result");
    const details = field(result, "details");
    const text = contentText(field(result, "content"));
    const failed = field(event, "isError") === true;

    if (tool.name === "yield" && !failed) {
      const data = field(details, "data");
      if (data !== undefined) {
        lane.lastMessage = typeof data === "string" ? data : encodeResult(data);
      }
    }
    if (tool.name === "todo" && !failed) {
      const phases = field(details, "phases");
      if (Array.isArray(phases)) return yield* writeTodos(lane, phases);
    }
    if (tool.name === "ask" && !failed) return;
    if (tool.name === "wait" && !/^## Completed/mu.test(text)) return;
    if (tool.name === "task") {
      yield* reportQueue(callId, details, true);
      const results = field(details, "results");
      for (const entry of Array.isArray(results) ? results : []) {
        const agent = agents.get(str(entry, "id") ?? "");
        const output = str(entry, "output");
        if (agent === undefined || !output?.trim() || agent.result === output) continue;
        agent.result = output;
        yield* writeAgent(agent);
      }
      if (!failed && [...agents.values()].some((agent) => agent.callId === callId)) return;
    }

    const background = field(details, "async");
    const jobId = str(background, "jobId");
    if (isOmpProcessTool(tool.name) && str(background, "state") === "running" && jobId) {
      if (tool.early !== undefined) {
        return yield* writeTool(lane, tool, tool.early.status, tool.early.result);
      }
      tool.jobId = jobId;
      lane.jobs.set(callId, tool);
      return yield* writeTool(lane, tool, "running", result);
    }
    yield* writeTool(
      lane,
      tool,
      !failed ? "completed" : text.trimEnd().endsWith("[aborted]") ? "interrupted" : "failed",
      result,
    );
  });

  /** The wake message names jobs that ended, in case their own last update never arrived. */
  const settleReportedJobs = Effect.fnUntraced(function* (lane: Lane, event: unknown) {
    for (const job of asyncJobs(event)) {
      const status = jobStatus(str(job, "status"));
      const tool = [...lane.jobs.values()].find((entry) => entry.jobId === str(job, "jobId"));
      if (status === undefined || tool === undefined) continue;
      lane.jobs.delete(tool.callId);
      yield* writeTool(lane, tool, status, { details: job });
    }
  });

  const writeAgent = Effect.fnUntraced(function* (agent: Agent) {
    const { parent, lane, status, title, prompt, result, startedAt, completedAt } = agent;
    const now = yield* DateTime.now;
    const nativeItemRef = ref(agent.id);
    const progress =
      status === "running" && agent.progress !== undefined ? { progress: agent.progress } : {};
    const [model, level] = agent.model === null ? [null] : splitThinkingLevel(agent.model);
    const node = { nodeId: agent.nodeId, nativeItemRef, status, startedAt, completedAt };
    yield* emitNode(parent, node, "subagent");
    yield* emit({
      type: "node.updated",
      driver,
      node: {
        id: lane.rootNodeId,
        threadId: lane.threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: lane.rootNodeId,
        kind: "root_turn",
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });
    yield* emit({
      type: "subagent.updated",
      driver,
      subagent: {
        id: agent.nodeId,
        threadId: parent.threadId,
        runId: parent.runId,
        parentNodeId: parent.rootNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: agent.childThreadId,
        nativeTaskRef: nativeItemRef,
        prompt,
        title,
        model,
        ...(model === null
          ? {}
          : {
              modelSelection: {
                instanceId: providerInstanceId,
                model,
                ...(level === undefined ? {} : { options: [{ id: "thinking", value: level }] }),
              },
            }),
        status,
        stoppable: true,
        ...progress,
        result,
        startedAt,
        completedAt,
        updatedAt: now,
      },
    });
    yield* emitItem({
      id: agent.itemId,
      threadId: parent.threadId,
      runId: parent.runId,
      nodeId: agent.nodeId,
      providerThreadId: parent.providerThreadId,
      providerTurnId: parent.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal: agent.ordinal,
      status,
      title,
      startedAt,
      completedAt,
      updatedAt: now,
      type: "subagent",
      subagentId: agent.nodeId,
      origin: "provider_native",
      driver,
      providerInstanceId,
      childThreadId: agent.childThreadId,
      prompt,
      ...progress,
      result,
    });
  });

  const writeUserMessage = Effect.fnUntraced(function* (
    agent: Agent,
    key: string,
    text: string,
    createdBy: "agent" | "user" = "agent",
  ) {
    const { lane } = agent;
    const { message, turnItem } = makeSubagentConversationArtifacts({
      messageId: ids.derive.messageFromProviderItem(derived(key)),
      ...(createdBy === "agent" ? { senderThreadId: agent.parent.threadId } : {}),
      turnItemId: ids.derive.turnItemFromProviderItem(derived(key)),
      threadId: lane.threadId,
      rootNodeId: lane.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: ref(key),
      role: "user",
      text,
      ordinal: laneOrdinal(lane, key),
      now: yield* DateTime.now,
    });
    yield* emit({ type: "message.updated", driver, message: { ...message, createdBy } });
    yield* emitItem(turnItem.type === "user_message" ? { ...turnItem, createdBy } : turnItem);
  });

  const writeAgentThread = Effect.fnUntraced(function* (
    agent: Agent,
    contextUsage?: ThreadTokenUsageSnapshot,
  ) {
    const now = yield* DateTime.now;
    yield* emit({
      type: "provider_thread.updated",
      driver,
      providerThread: {
        id: ids.derive.providerThread({ driver, nativeThreadId: agentKey(agent.id) }),
        driver,
        providerInstanceId,
        providerSessionId: input.providerThread.providerSessionId,
        appThreadId: agent.childThreadId,
        ownerNodeId: agent.nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        ...(contextUsage === undefined ? {} : { contextUsage }),
        ...(agentDevenv === undefined ? {} : { nativeMetadata: { agentDevenv } }),
        createdAt: agent.startedAt,
        updatedAt: now,
      },
    });
  });

  const addAgent = Effect.fnUntraced(function* (
    id: string,
    payload: unknown,
    callId: string | undefined,
    status: "pending" | "running",
  ) {
    const previous = agents.get(id);
    const parent = agents.get(parentAgentId(id) ?? "")?.lane ?? root;
    const now = yield* DateTime.now;
    const nativeKey = agentKey(id);
    const nodeId = ids.derive.nodeFromProviderItem(derived(nativeKey));
    const childThreadId = ids.derive.subagentThread({
      driver,
      providerInstanceId,
      nativeThreadId: nativeKey,
    });
    const itemKey = `${root.key}:agent:${id}`;
    const ordinal = laneOrdinal(parent, itemKey);
    const lane = makeLane(
      {
        key: `${itemKey}:${previous === undefined ? 0 : previous.lane.ordinals.size}`,
        threadId: childThreadId,
        runId: null,
        rootNodeId: ids.derive.nodeFromProviderItem(derived(`${nativeKey}:root`)),
        providerThreadId: null,
        providerTurnId: null,
        // Later turns must sort after this one's rows in the same child thread.
        ordinalBase: input.providerTurnOrdinal * 10_000,
      },
      previous?.lane.ordinals,
    );
    const agent: Agent = {
      id,
      nodeId,
      childThreadId,
      itemId: ids.derive.turnItemFromProviderItem(derived(itemKey)),
      ordinal,
      parent,
      lane,
      callId,
      title: str(payload, "description")?.trim() || id,
      startedAt: now,
      prompt: "",
      model: previous?.model ?? null,
      progress: undefined,
      status,
      result: null,
      completedAt: null,
    };
    // The prompt arrives with the first progress frame but belongs on top.
    laneOrdinal(lane, `${lane.key}:prompt`);
    // Re-inserted, so children always follow their parents.
    agents.delete(id);
    agents.set(id, agent);
    runningSubagents.set(nodeId, id);
    yield* emit({
      type: "app_thread.created",
      driver,
      createOnly: true,
      runId: input.runId,
      appThread: {
        ...makeSubagentChildThread({
          parentThread: input.appThread,
          childThreadId,
          parentNodeId: nodeId,
          activeProviderThreadId: null,
          providerInstanceId,
          modelSelection: input.modelSelection,
          title: subagentThreadTitle({
            parentTitle: input.appThread.title,
            title: agent.title,
            prompt: "",
            ordinal,
          }),
          now,
          createdBy: "agent",
          creationSource: "provider",
        }),
        lineage: {
          parentThreadId: parent.threadId,
          relationshipToParent: "subagent",
          rootThreadId: input.appThread.lineage.rootThreadId,
        },
      },
    });
    if (agentDevenv) yield* writeAgentThread(agent);
    yield* writeAgent(agent);
    return agent;
  });

  const startAgent = Effect.fnUntraced(function* (id: string, payload: unknown) {
    const agent = agents.get(id);
    // OMP repeats the started frame of a running agent.
    if (agent?.status === "running") return;
    if (agent?.status !== "pending") {
      yield* addAgent(id, payload, str(payload, "parentToolCallId"), "running");
      return;
    }
    agent.status = "running";
    agent.startedAt = yield* DateTime.now;
    agent.title = str(payload, "description")?.trim() || agent.title;
    yield* writeAgent(agent);
  });

  /**
   * A `task` call names all its subagents at once, also those omp starts only after the turn. One
   * that ends before it starts has no lifecycle frame, only its state here.
   */
  const reportQueue = Effect.fnUntraced(function* (
    callId: string,
    details: unknown,
    isOpen: boolean,
  ) {
    const progress = field(details, "progress");
    for (const entry of Array.isArray(progress) ? progress : []) {
      const id = str(entry, "id");
      if (id === undefined) continue;
      const agent = agents.get(id);
      const state = str(entry, "status");
      if (state === "pending" || state === "running") {
        if (!isOpen || agent?.callId === callId || agent?.status === "running") continue;
        yield* updateAgent(yield* addAgent(id, entry, callId, "pending"), entry);
      } else if (agent?.status === "pending" && agent.callId === callId) {
        yield* settleAgent(agent, jobStatus(state) ?? "interrupted");
      }
    }
  });

  const updateAgent = Effect.fnUntraced(function* (agent: Agent, payload: unknown) {
    const progress = field(payload, "progress");
    const tool = str(progress, "currentTool");
    const text =
      str(progress, "stage")?.trim() ||
      str(progress, "lastIntent")?.trim() ||
      (tool === undefined ? undefined : `Running ${tool}`);
    const nextProgress =
      text === undefined ? agent.progress : graphemePrefix(text, MAX_PROGRESS_CHARS);
    const nextModel = str(progress, "resolvedModel") ?? agent.model;
    const prompt = agent.prompt || str(payload, "assignment") || str(payload, "task") || "";
    if (nextProgress === agent.progress && nextModel === agent.model && prompt === agent.prompt) {
      return;
    }
    const firstPrompt = agent.prompt === "" && prompt !== "";
    agent.progress = nextProgress;
    agent.model = nextModel;
    agent.prompt = prompt;
    if (firstPrompt) yield* writeUserMessage(agent, `${agent.lane.key}:prompt`, prompt);
    yield* writeAgent(agent);
  });

  /** Ends whatever a lane left open once its agent stopped. */
  const settleLane = Effect.fnUntraced(function* (lane: Lane, status: Ended) {
    yield* closeMessage(lane);
    // Without an end frame a call's outcome is unknown, even in a completed turn.
    const open = status === "completed" ? "interrupted" : status;
    const tools = [...lane.tools.values()];
    lane.tools.clear();
    for (const tool of tools) {
      if (!TOOLS_WITH_NATIVE_ROWS.has(tool.name)) yield* writeTool(lane, tool, open);
    }
    if (lane.compaction !== undefined) {
      yield* writeCompaction(lane, lane.compaction, open, "Context compaction stopped");
      lane.compaction = undefined;
    }
    yield* endRetry(lane, status);
  });

  const settleJobs = Effect.fnUntraced(function* (lane: Lane, status: Ended) {
    const jobs = [...lane.jobs.values()];
    lane.jobs.clear();
    for (const tool of jobs) yield* writeTool(lane, tool, status);
  });

  const settleAgent: (agent: Agent, status: Ended) => Effect.Effect<void> = Effect.fnUntraced(
    function* (agent, status) {
      if (!isOrchestrationV2WorkActive(agent.status)) return;
      // It ends with its queue, and says nothing more about it.
      for (const child of agents.values()) {
        if (child.parent === agent.lane && child.status === "pending") {
          yield* settleAgent(child, "interrupted");
        }
      }
      yield* settleLane(agent.lane, status);
      // Its frames stop with it, so nothing would ever end these.
      yield* settleJobs(agent.lane, status === "completed" ? "interrupted" : status);
      agent.status = status;
      agent.completedAt = yield* DateTime.now;
      agent.result =
        (status === "failed" ? agent.lane.failure?.message : undefined) ??
        agent.lane.lastMessage ??
        null;
      runningSubagents.delete(agent.nodeId);
      yield* writeAgent(agent);
    },
  );

  const addUsage = Effect.fnUntraced(function* (lane: Lane, message: unknown) {
    const usage = field(message, "usage");
    const known = num(usage, "input") !== undefined && num(usage, "output") !== undefined;
    const uncached = count(usage, "input");
    const cacheRead = count(usage, "cacheRead");
    const cacheWrite = count(usage, "cacheWrite");
    const inputTokens = uncached + cacheRead + cacheWrite;
    const outputTokens = count(usage, "output");
    if (lane !== root) {
      totals.otherInput += inputTokens;
      totals.otherOutput += outputTokens;
      return;
    }
    totals.messages += 1;
    const provider = str(message, "provider")?.trim();
    const modelId = str(message, "model")?.trim();
    if (provider && modelId) {
      model = `${provider}/${modelId}`;
      models.add(model);
    }
    if (!known) return;
    totals.counted += 1;
    totals.input += inputTokens;
    totals.cacheRead += cacheRead;
    totals.cacheWrite += cacheWrite;
    totals.output += outputTokens;
    const reasoning =
      num(usage, "reasoningTokens") === undefined ? undefined : count(usage, "reasoningTokens");
    if (reasoning !== undefined) totals.reasoning = (totals.reasoning ?? 0) + reasoning;
    const usedTokens = count(usage, "contextTokens") || count(usage, "totalTokens");
    // A failed request reports zeros; the context it left behind is unchanged.
    if (usedTokens === 0) return;
    tokenUsage = {
      usedTokens,
      inputTokens,
      cachedInputTokens: cacheRead,
      outputTokens,
      ...(reasoning === undefined ? {} : { reasoningOutputTokens: reasoning }),
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
  });

  const updateMessage = Effect.fnUntraced(function* (lane: Lane, update: unknown) {
    const type = str(update, "type");
    if (type === "start") {
      // The provider restarted this message, so its blocks stream again from nothing.
      for (const segment of lane.segments.values()) {
        segment.text = "";
        segment.closed = false;
      }
      return;
    }
    const kind = type?.startsWith("text_")
      ? "text"
      : type?.startsWith("thinking_")
        ? "thinking"
        : undefined;
    if (type === undefined || kind === undefined) return;
    // OMP reports a retry's end only after the message; output already means it recovered.
    yield* endRetry(lane, "completed");
    const segment = yield* openSegment(lane, kind, num(update, "contentIndex") ?? 0);
    if (type.endsWith("_start")) {
      segment.text = "";
      segment.closed = false;
    } else if (type.endsWith("_end")) {
      yield* closeSegment(lane, segment, str(update, "content") ?? segment.text);
    } else if (type.endsWith("_delta") && !segment.closed) {
      segment.text += str(update, "delta") ?? "";
      dirtyText.set(segment, lane);
      yield* scheduleFlush;
    }
  });

  const endAssistantMessage = Effect.fnUntraced(function* (lane: Lane, message: unknown) {
    const content = field(message, "content");
    if (Array.isArray(content)) {
      // OMP can insert blocks into the final message, so pair them by order, not index.
      const streamed = {
        text: [...lane.segments.values()].filter((segment) => segment.kind === "text"),
        thinking: [...lane.segments.values()].filter((segment) => segment.kind === "thinking"),
      };
      streamed.text.sort((left, right) => left.index - right.index);
      streamed.thinking.sort((left, right) => left.index - right.index);
      for (const [index, block] of content.entries()) {
        const kind = str(block, "type");
        if (kind !== "text" && kind !== "thinking") continue;
        const segment =
          streamed[kind].shift() ??
          (yield* openSegment(lane, kind, index, `final:${kind}:${index}`));
        yield* closeSegment(lane, segment, str(block, kind) ?? "");
      }
      for (const segment of [...streamed.text, ...streamed.thinking]) {
        yield* closeSegment(lane, segment, "");
      }
      const text = contentText(content);
      if (text.trim().length > 0) lane.lastMessage = text;
    }
    yield* closeMessage(lane);
    lane.failure =
      str(message, "stopReason") === "error"
        ? {
            message: str(message, "errorMessage") ?? "oh-my-pi reported a model error.",
            httpStatus: num(message, "errorStatus"),
          }
        : undefined;
    yield* addUsage(lane, message);
  });

  const endMessage = Effect.fnUntraced(function* (lane: Lane, event: unknown) {
    const message = field(event, "message");
    const role = str(message, "role");
    if (role === "assistant") return yield* endAssistantMessage(lane, message);
    if (role === "custom") {
      if (str(message, "customType") === "async-result") {
        return yield* settleReportedJobs(lane, event);
      }
      if (field(message, "display") !== true) return;
      if (MODEL_FACING_MESSAGES.has(field(message, "customType"))) return;
      return yield* emitNotice(lane, contentText(field(message, "content")));
    }
    if (role !== "user" || lane === root || lane.messages === 0) return;
    // The first one is the prompt, already shown; later ones steer the subagent.
    const agent = [...agents.values()].find((entry) => entry.lane === lane);
    const text = contentText(field(message, "content"));
    if (agent !== undefined && text.trim().length > 0) {
      yield* writeUserMessage(
        agent,
        `${lane.key}:user:${lane.rows++}`,
        text,
        str(message, "attribution") === "user" ? "user" : "agent",
      );
    }
  });

  const startRetry = Effect.fnUntraced(function* (lane: Lane, event: unknown) {
    const attempt = Math.max(1, count(event, "attempt"));
    const retry: Retry = {
      startedAt: lane.retry?.startedAt ?? (yield* DateTime.now),
      failure: failureFor(str(event, "errorMessage") ?? "The model request failed.", true),
      retry: {
        attempt,
        maxAttempts: Math.max(attempt, count(event, "maxAttempts")),
        retryDelayMs: count(event, "delayMs"),
      },
    };
    lane.retry = retry;
    yield* writeRetry(lane, retry, "running");
  });

  const handleSession = Effect.fnUntraced(function* (lane: Lane, event: unknown) {
    switch (str(event, "type")) {
      case "message_start":
        if (str(field(event, "message"), "role") === "assistant" && lane.segments.size > 0) {
          yield* closeMessage(lane);
        }
        return;
      case "message_update":
        return yield* updateMessage(lane, field(event, "assistantMessageEvent"));
      case "message_end":
        return yield* endMessage(lane, event);
      case "tool_execution_start": {
        const callId = str(event, "toolCallId");
        if (callId === undefined || lane.tools.has(callId)) return;
        const tool = yield* openTool(lane, event, callId);
        if (!TOOLS_WITH_NATIVE_ROWS.has(tool.name)) yield* writeTool(lane, tool, "running");
        return;
      }
      case "tool_execution_update":
        return yield* updateTool(lane, event);
      case "tool_execution_end":
        return yield* endTool(lane, event);
      case "todo_updated": {
        const phases = field(event, "phases");
        return Array.isArray(phases) ? yield* writeTodos(lane, phases) : undefined;
      }
      case "auto_compaction_start":
      case "manual_compaction_start":
        return replacesHistory(event) ? yield* startCompaction(lane) : undefined;
      case "auto_compaction_end":
      case "manual_compaction_end":
        return yield* endCompaction(lane, event);
      case "auto_retry_start":
        return yield* startRetry(lane, event);
      case "auto_retry_end": {
        if (field(event, "success") === true) {
          lane.failure = undefined;
          return yield* endRetry(lane, "completed");
        }
        const error = str(event, "finalError");
        const message = error ?? lane.failure?.message ?? lane.retry?.failure.message;
        if (message !== undefined) {
          lane.failure = { message, httpStatus: lane.failure?.httpStatus };
        }
        if (lane.retry !== undefined && error !== undefined) {
          lane.retry = { ...lane.retry, failure: failureFor(error, false) };
        }
        return yield* endRetry(lane, "failed");
      }
      case "retry_fallback_applied": {
        const reason = str(event, "reason");
        return yield* emitNotice(
          lane,
          `Switched from ${str(event, "from") ?? "the model"} to ${str(event, "to") ?? "a fallback model"}${reason ? `: ${reason}` : "."}`,
          "warning",
        );
      }
      case "notice": {
        const level = str(event, "level");
        return yield* emitNotice(
          lane,
          str(event, "message") ?? "",
          level === "warning" || level === "error" ? level : "info",
        );
      }
      case "t3_call":
        return yield* writeNestedCall(lane, event);
      case "extension_error":
        return yield* emitNotice(
          lane,
          `Extension failed: ${str(event, "error") ?? "unknown error"}`,
          "error",
        );
      case "command_output": {
        // Only rows can be stored between turns, not the message an assistant row points to.
        if (late) return yield* emitNotice(lane, str(event, "text") ?? "");
        localCommand = true;
        const id = `command:${lane.rows++}`;
        yield* closeSegment(
          lane,
          yield* openSegment(lane, "text", 0, id),
          str(event, "text") ?? "",
        );
        // Not part of a model message, whose blocks are paired by order.
        lane.segments.delete(id);
        return;
      }
    }
  });

  const handleSubagent = Effect.fnUntraced(function* (id: string, event: Record<string, unknown>) {
    const payload = event["payload"];
    if (event["type"] === "subagent_lifecycle" && str(payload, "status") === "started") {
      return yield* startAgent(id, payload);
    }
    const agent = agents.get(id);
    if (agent === undefined || !isOrchestrationV2WorkActive(agent.status)) return;
    if (event["type"] === "subagent_progress") return yield* updateAgent(agent, payload);
    if (event["type"] === "subagent_event") {
      return yield* handleSession(agent.lane, field(payload, "event"));
    }
    if (event["type"] === "t3_call") return yield* writeNestedCall(agent.lane, event);
    const status = str(payload, "status");
    if (status === "completed" || status === "failed") return yield* settleAgent(agent, status);
    if (status === "aborted") yield* settleAgent(agent, "interrupted");
  });

  /** Keeps the run listening while work can outlive its turn. */
  const announceWork = Effect.suspend(() => {
    const pending = root.jobs.size > 0 || runningSubagents.size > 0;
    if (pending === announcedWork) return Effect.void;
    announcedWork = pending;
    return emit({
      type: "background_work.updated",
      driver,
      providerTurnId: providerTurn.id,
      pending,
    });
  });

  const isLiveAgent = (id: string | undefined) => {
    const agent = agents.get(id ?? "");
    return agent !== undefined && isOrchestrationV2WorkActive(agent.status);
  };

  const hasQueued = (callId: string) => {
    for (const agent of agents.values()) {
      if (agent.status === "pending" && agent.callId === callId) return true;
    }
    return false;
  };

  const owns: OmpActivity["owns"] = (event) => {
    const id = frameAgentId(event);
    if (id !== undefined) {
      return (
        isLiveAgent(id) ||
        isLiveAgent(parentAgentId(id)) ||
        // A script that runs on as a job can start subagents too.
        root.jobs.has(str(event["payload"], "parentToolCallId") ?? "")
      );
    }
    switch (event["type"]) {
      case "tool_execution_update": {
        const callId = str(event, "toolCallId") ?? "";
        return root.jobs.has(callId) || hasQueued(callId);
      }
      case "auto_compaction_end":
      case "manual_compaction_end":
        return root.compaction !== undefined;
      case "t3_call":
        return root.jobs.has(str(event, "parentToolCallId") ?? "");
    }
    return (
      event["type"] === "message_end" &&
      asyncJobs(event).some((job) =>
        [...root.jobs.values()].some((tool) => tool.jobId === str(job, "jobId")),
      )
    );
  };

  const handle: OmpActivity["handle"] = (event) =>
    permit.withPermit(
      Effect.suspend(() => {
        late = ended !== undefined && LATE_FRAMES.has(event["type"]);
        if (ended !== undefined && !late && !owns(event)) return Effect.void;
        const id = frameAgentId(event);
        return (id === undefined ? handleSession(root, event) : handleSubagent(id, event)).pipe(
          Effect.andThen(announceWork),
          Effect.ensuring(Effect.sync(() => (late = false))),
        );
      }),
    );

  const finish: OmpActivity["finish"] = (status) =>
    permit.withPermit(
      Effect.suspend(() => {
        ended = status;
        return settleLane(root, status).pipe(
          Effect.andThen(writeLeftoverPages),
          Effect.andThen(mcpSessions.clearToolResults(input.threadId)),
        );
      }),
    );

  const stopBackground: OmpActivity["stopBackground"] = (status) =>
    permit.withPermit(
      Effect.gen(function* () {
        for (const agent of [...agents.values()].toReversed()) yield* settleAgent(agent, status);
        yield* settleJobs(root, status);
        yield* announceWork;
        // A compaction can start between turns.
        late = true;
        yield* settleLane(root, status);
        late = false;
      }),
    );

  const measureContext: OmpActivity["measureContext"] = Effect.fnUntraced(function* (
    { usedTokens, maxTokens },
    compacted,
  ) {
    tokenUsage = {
      ...(tokenUsage === undefined || compacted
        ? { usedTokens, updatedAt: DateTime.formatIso(yield* DateTime.now) }
        : tokenUsage),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    };
  });

  const reportAgentUsage: OmpActivity["reportAgentUsage"] = Effect.fnUntraced(
    function* (id, contextUsage) {
      const agent = agents.get(id);
      if (agent === undefined) return false;
      yield* writeAgentThread(agent, contextUsage);
      return true;
    },
  );

  const turnTokenUsage = (): TurnTokenUsage => {
    const common = {
      usageScope: "main_agent" as const,
      hasSubagents: agents.size > 0,
      ...(models.size === 0 ? {} : { models: [...models] }),
      ...(localCommand && totals.messages === 0 ? { localCommand: true } : {}),
      ...(totals.otherInput + totals.otherOutput === 0
        ? {}
        : { otherUsage: { inputTokens: totals.otherInput, outputTokens: totals.otherOutput } }),
    };
    if (totals.counted === 0) return { ...common, usageStatus: "unavailable" };
    return {
      ...common,
      usageStatus:
        ended === "completed" && totals.counted === totals.messages ? "complete" : "partial",
      inputTokens: totals.input,
      cachedInputTokens: totals.cacheRead,
      cacheCreationTokens: totals.cacheWrite,
      outputTokens: totals.output,
      ...(totals.reasoning === undefined ? {} : { reasoningTokens: totals.reasoning }),
    };
  };

  const activity: OmpActivity = {
    handle,
    finish,
    stopBackground,
    owns,
    measureContext,
    reportAgentUsage,
    usage: () => ({
      ...(tokenUsage === undefined ? {} : { tokenUsage }),
      turnTokenUsage: turnTokenUsage(),
      ...(model === undefined ? {} : { model }),
    }),
    failure: () => root.failure,
    showPlan,
    toolNode: (toolCallId) => root.tools.get(toolCallId ?? "")?.nodeId,
    ordinal: (nativeItemId) => laneOrdinal(root, nativeItemId),
    pendingBackgroundTasks: () => [
      ...[...root.jobs.values()].map((tool) => {
        const command = str(tool.args, tool.name === "eval" ? "code" : "command") ?? "";
        const label = tool.name === "eval" ? str(tool.args, "title") : command;
        const description = tool.intent?.trim() || label?.trim();
        return {
          taskId: tool.jobId ?? tool.callId,
          itemId: tool.itemId,
          nativeItemId: tool.callId,
          kind: "command" as const,
          command,
          ...(description ? { description } : {}),
        };
      }),
      ...[...agents.values()]
        .filter((agent) => isOrchestrationV2WorkActive(agent.status))
        .map((agent) => ({
          taskId: agent.id,
          itemId: agent.itemId,
          kind: "subagent" as const,
          childThreadId: agent.childThreadId,
          description: agent.title,
        })),
    ],
    runningSubagents,
  };
  return activity;
});
