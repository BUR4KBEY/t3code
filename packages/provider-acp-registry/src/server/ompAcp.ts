import * as NodeNet from "node:net";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import type {
  AcpAdapterExtensionContext,
  AcpAdapterFlavor,
  AcpAdapterSubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  type ElicitationQuestionForm,
  parseElicitationForm,
} from "@t3tools/provider-acp/server/elicitationForm";
import {
  type AcpToolCallState,
  findModelConfigOption,
} from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import {
  OMP_BRIDGE_EXTENSION_SOURCE,
  OMP_BRIDGE_PROTOCOL_VERSION,
  OMP_BRIDGE_SOCKET_ENV,
} from "./ompBridgeExtension.ts";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

/** omp lists each skill as a `skill:<name>` command and expands `/skill:<name>` anywhere in a prompt. */
export const OMP_SKILL_COMMAND_PREFIX = "skill:";

/** omp relays a provider 429 as an ACP internal error carrying the provider's retry hint. */
export function ompUsageLimitResetAt(message: string, nowMs: number): string | undefined {
  const retryMs = /\b429\b.*\bretry-after-ms=(\d+)/s.exec(message)?.[1];
  return retryMs === undefined
    ? undefined
    : DateTime.formatIso(DateTime.makeUnsafe(nowMs + Number(retryMs)));
}

const OMP_OUTAGE =
  /\bProvider request failed: (?:(?:502|503|504|529)\b|(?!\d{3}\b).*\b(?:server_is_overloaded|stream_incomplete)\b)/s;

/**
 * The provider's earliest retry time (null when it gave none) if omp stopped because the provider
 * was down. omp retries first, so this is the last of several tries. A 429 is a limit, and other
 * statuses fail the same way again.
 */
export function ompOutageRetryAt(message: string, nowMs: number): string | null | undefined {
  if (!OMP_OUTAGE.test(message)) return undefined;
  const retryMs = /\bretry-after-ms=(\d+)/.exec(message)?.[1];
  return retryMs === undefined
    ? null
    : DateTime.formatIso(DateTime.makeUnsafe(nowMs + Number(retryMs)));
}

const isForm = Schema.is(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
);
const choice = Schema.Struct({
  const: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
});
const isQuestion = Schema.is(
  Schema.Struct({
    title: TrimmedNonEmptyString,
    description: Schema.optional(Schema.String),
    type: Schema.Literal("string"),
    oneOf: Schema.Array(choice),
    default: Schema.optional(Schema.Unknown),
  }),
);
const isCompanion = Schema.is(
  Schema.Struct({ type: Schema.Literal("string"), title: Schema.Literal("Other (type your own)") }),
);
const isTitledField = Schema.is(
  Schema.Struct({ title: TrimmedNonEmptyString, description: Schema.optional(Schema.String) }),
);
/** omp's formDialog message when the form has no intro text. */
const FORM_DIALOG_DEFAULT_MESSAGE = "Fill in the form";

type ElicitationRequest = Parameters<NonNullable<AcpAdapterFlavor["extractElicitationForm"]>>[0];

export const extractOmpElicitationForm: NonNullable<AcpAdapterFlavor["extractElicitationForm"]> = (
  request,
) => extractAskDialogForm(request) ?? extractFormDialogForm(request);

/**
 * omp's HTML `ask` names fields after the form's inputs and puts each legend in the field's
 * title, with the form's intro (or a placeholder) as the message. A text or number field's
 * description is its input's placeholder, and a checkbox group's Other field describes its box.
 */
function extractFormDialogForm(request: ElicitationRequest): ElicitationQuestionForm | undefined {
  if (request.mode !== "form" || !isForm(request.requestedSchema)) return undefined;
  const form = parseElicitationForm(request.requestedSchema, request.message);
  if (form === undefined) return undefined;
  const { properties } = request.requestedSchema;
  const intro = request.message.trim();
  return {
    questions: form.questions.map((question, index) => {
      const field = properties[question.id];
      if (!isTitledField(field)) return question;
      const description = field.description?.trim();
      const typed = question.options.length === 0;
      const asked =
        description && !typed
          ? question
          : {
              ...question,
              header:
                intro && intro !== FORM_DIALOG_DEFAULT_MESSAGE ? intro : `Question ${index + 1}`,
              question: field.title,
              ...(typed && description ? { placeholder: description } : {}),
            };
      return withOtherPlaceholder(asked, properties);
    }),
    respond: (answers) => {
      const content = form.content(answers);
      return content === undefined ? { action: "cancel" } : { action: "accept", content };
    },
  };
}

function withOtherPlaceholder(
  question: OrchestrationV2UserInputQuestion,
  properties: Readonly<Record<string, unknown>>,
): OrchestrationV2UserInputQuestion {
  if (question.customAnswerWithSelections !== true) return question;
  const other = properties[`${question.id}__other`] ?? properties[`${question.id}_other`];
  const placeholder = isTitledField(other) ? other.description?.trim() : undefined;
  return placeholder ? { ...question, placeholder } : question;
}

/** OMP askDialog pairs qN choices with qN__other and puts the question in title. */
function extractAskDialogForm(request: ElicitationRequest): ElicitationQuestionForm | undefined {
  if (request.mode !== "form" || !isForm(request.requestedSchema)) return undefined;
  const { properties } = request.requestedSchema;
  const questions: OrchestrationV2UserInputQuestion[] = [];
  for (const [id, field] of Object.entries(properties)) {
    if (!/^q\d+$/.test(id)) continue;
    if (!isQuestion(field) || !isCompanion(properties[`${id}__other`])) return undefined;
    const choices = field.oneOf;
    if (choices.length === 0) return undefined;
    questions.push({
      id,
      header: field.description?.trim() || `Question ${questions.length + 1}`,
      question: field.title,
      options: choices.map((option) => ({
        label: option.title,
        value: option.const,
        description: option.description?.trim() || option.title,
        ...(option.const === field.default ? { recommended: true } : {}),
      })),
    });
  }
  // Do not hide unknown fields or partially reinterpret a different form.
  if (questions.length === 0 || Object.keys(properties).length !== questions.length * 2)
    return undefined;
  return {
    questions,
    respond: (answers) => {
      const content: Record<string, string> = {};
      for (const question of questions) {
        const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
        if (answer === undefined) continue;
        if (typeof answer !== "string" || !answer.trim()) return { action: "cancel" };
        if (question.options.some((option) => option.value === answer))
          content[question.id] = answer;
        else content[`${question.id}__other`] = answer;
      }
      return { action: "accept", content };
    },
  };
}

const CHILD_SESSION_PREFIX = "omp:";
const MAIN_AGENT_PREFIX = "acp:";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const string = (value: unknown) => (typeof value === "string" ? value : undefined);

const isInjectedSteer = Schema.is(Schema.Struct({ outcome: Schema.Literal("injected") }));

/**
 * omp queues `_session/steering` into the running turn without stopping its tools. It returns
 * no steer id. With no turn running (`promptRequired`) or on `failed`, the steer becomes a follow-up.
 */
export const ompSteering: NonNullable<AcpAdapterFlavor["steering"]> = {
  supported: (initializeResult) =>
    record(record(initializeResult._meta)?.steering)?.supported === true,
  send: (runtime, sessionId, text, images) =>
    runtime
      .request("_session/steering", {
        sessionId,
        prompt: [...(text.length > 0 ? [{ type: "text", text }] : []), ...images],
      })
      .pipe(
        Effect.flatMap((result) =>
          isInjectedSteer(result)
            ? Effect.succeed({})
            : Effect.logInfo("omp declined a steer", { result }).pipe(
                Effect.as("declined" as const),
              ),
        ),
      ),
};

// The other actions (shake, spotlight, smolscan) only trim old tool output, often finding none.
const HISTORY_REPLACING_COMPACTIONS: Readonly<Record<string, true>> = {
  "context-full": true,
  handoff: true,
  remote: true,
  snapcompact: true,
};
const OmpCompactionStart = Schema.Struct({ sessionId: Schema.String, action: Schema.String });
const OmpCompactionEnd = Schema.Struct({
  sessionId: Schema.String,
  action: Schema.String,
  aborted: Schema.Boolean,
  errorMessage: Schema.optional(Schema.String),
  /** Present only when the compaction was applied. */
  tokensBefore: Schema.optional(Schema.Number),
});
const OmpRetryStart = Schema.Struct({
  sessionId: Schema.String,
  attempt: Schema.Number,
  maxAttempts: Schema.Number,
  delayMs: Schema.Number,
  errorMessage: Schema.String,
});

/** Shows omp's automatic compactions and provider retries, which it reports outside ACP's own updates. */
export const registerOmpNotifications = Effect.fn("registerOmpNotifications")(function* (
  context: AcpAdapterExtensionContext,
) {
  let open: string | undefined;
  yield* context.runtime.handleExtNotification(
    "_omp/compaction/start",
    OmpCompactionStart,
    Effect.fnUntraced(function* ({ sessionId, action }) {
      if (HISTORY_REPLACING_COMPACTIONS[action] !== true) return;
      // The id names a stored row, so it must differ from those of earlier omp processes.
      open = `omp-${yield* Clock.currentTimeMillis}`;
      yield* context.injectSessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "compaction_update",
          compactionId: open,
          status: "in_progress",
        },
      });
    }),
  );
  yield* context.runtime.handleExtNotification(
    "_omp/compaction/end",
    OmpCompactionEnd,
    Effect.fnUntraced(function* ({ sessionId, action, aborted, errorMessage, tokensBefore }) {
      if (HISTORY_REPLACING_COMPACTIONS[action] !== true) return;
      const compactionId = open;
      open = undefined;
      const applied = tokensBefore !== undefined && !aborted;
      // An idle compaction has no turn to show it in, but the next prompt still needs T3's notes.
      if (applied) yield* context.markSessionCompacted(sessionId);
      if (compactionId === undefined) return;
      yield* context.injectSessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "compaction_update",
          compactionId,
          status: applied ? "completed" : "cancelled",
          ...(applied || errorMessage === undefined ? {} : { error: errorMessage }),
        },
      });
    }),
  );
  yield* context.runtime.handleExtNotification("_omp/retry/start", OmpRetryStart, (notice) =>
    context.reportProviderRetry({
      sessionId: notice.sessionId,
      failure: makeProviderFailure({
        message: notice.errorMessage,
        class: "provider_error",
        retryable: true,
      }),
      retry: {
        attempt: notice.attempt,
        maxAttempts: notice.maxAttempts,
        retryDelayMs: Math.max(0, Math.round(notice.delayMs)),
      },
    }),
  );
});

const PROGRESS_STATUS: Record<string, AcpAdapterSubagentUpdate["status"]> = {
  pending: "pending",
  running: "running",
  completed: "completed",
  failed: "failed",
  aborted: "cancelled",
};

/**
 * One card per `task` child. The tool call id keys a card, so a resumed agent in a later call
 * gets its own card; the agent id (`progress[].id`) links the card to the bridge's child events.
 */
export function extractOmpSubagentUpdates(
  tool: AcpToolCallState,
  bridged: boolean,
): ReadonlyArray<AcpAdapterSubagentUpdate> | undefined {
  if (tool.data.name !== "task") return undefined;
  const input = record(tool.data.rawInput);
  if (input === undefined) return undefined;
  const items = Array.isArray(input.tasks) ? input.tasks.map(record) : [input];
  const context = string(input.context)?.trim() || undefined;
  const details = record(record(tool.data.rawOutput)?.details);
  const progress = (Array.isArray(details?.progress) ? details.progress : []).map(record);
  const results = (Array.isArray(details?.results) ? details.results : []).map(record);
  return items.flatMap((item, index) => {
    const task = string(item?.task);
    if (task === undefined) return [];
    const live = progress.find((entry) => entry?.index === index);
    const settled = results.find((entry) => entry?.index === index);
    const agentId = string(live?.id) ?? string(settled?.id);
    const status =
      (live === undefined ? undefined : PROGRESS_STATUS[string(live.status) ?? ""]) ??
      (settled !== undefined
        ? settled.aborted === true
          ? "cancelled"
          : settled.exitCode === 0
            ? "completed"
            : "failed"
        : tool.status === "failed"
          ? "failed"
          : live === undefined
            ? "pending"
            : "running");
    const active = status === "pending" || status === "running";
    return [
      {
        nativeTaskId: `${tool.toolCallId}:${index}`,
        childSessionId: agentId === undefined ? null : `${CHILD_SESSION_PREFIX}${agentId}`,
        prompt: context === undefined ? task : `${context}\n\n${task}`,
        title: agentId ?? string(item?.name) ?? null,
        model: string(live?.resolvedModel) ?? string(settled?.resolvedModel) ?? null,
        status,
        result: active ? null : (string(settled?.output) ?? string(settled?.error) ?? null),
        stoppable: bridged && active && agentId !== undefined,
      },
    ];
  });
}

/**
 * omp sends its todo list as ACP plan updates too, and the bridge lists running jobs. A `wait`
 * that delivers a finished job keeps its row: the job's output appears nowhere else.
 */
export function omitsOmpToolRow(tool: AcpToolCallState, bridged: boolean): boolean {
  if (tool.data.name === "todo") return true;
  if (tool.data.name !== "wait" || !bridged) return false;
  const content = record(tool.data.rawOutput)?.content;
  return !(
    Array.isArray(content) &&
    content.some((block) => /^## Completed/m.test(string(record(block)?.text) ?? ""))
  );
}

const BridgeAgent = Schema.Struct({
  id: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  kind: Schema.String,
});
const BridgeJob = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  status: Schema.String,
  label: Schema.String,
  endTime: Schema.NullOr(Schema.Number),
});
const BridgeMessage = Schema.Union([
  Schema.Struct({ t: Schema.Literal("hello"), version: Schema.Number }),
  Schema.Struct({ t: Schema.Literal("closed") }),
  Schema.Struct({
    t: Schema.Literal("usage"),
    agent: BridgeAgent,
    usage: ThreadTokenUsageSnapshot,
  }),
  Schema.Struct({
    t: Schema.Literal("message"),
    agent: BridgeAgent,
    id: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({
    t: Schema.Literal("tool"),
    agent: BridgeAgent,
    phase: Schema.Literals(["start", "end"]),
    id: Schema.String,
    name: Schema.String,
    title: Schema.optional(Schema.String),
    args: Schema.optional(Schema.Unknown),
    output: Schema.optional(Schema.String),
    isError: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    t: Schema.Literal("end"),
    agent: BridgeAgent,
    status: Schema.Literals(["completed", "failed", "cancelled"]),
    result: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    t: Schema.Literal("jobs"),
    agent: BridgeAgent,
    running: Schema.Array(BridgeJob),
    recent: Schema.Array(BridgeJob),
    /** When omp's main agent last went idle; null while it runs a turn. */
    idleSince: Schema.NullOr(Schema.Number),
  }),
  /** The session entry of the prompt that opened the main agent's running turn. */
  Schema.Struct({ t: Schema.Literal("prompt"), agent: BridgeAgent, id: Schema.String }),
]);
type BridgeMessage = typeof BridgeMessage.Type;
type BridgeJob = typeof BridgeJob.Type;
const decodeBridgeLine = Schema.decodeUnknownOption(Schema.fromJsonString(BridgeMessage));
const CLOSED_LINE = '{"t":"closed"}';
const encodeCancel = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ t: Schema.Literal("cancel"), agentId: Schema.String })),
);

const FastReply = Schema.Struct({
  t: Schema.Literal("fast"),
  id: Schema.Number,
  supported: Schema.Boolean,
  enabled: Schema.Boolean,
});
type FastReply = typeof FastReply.Type;
const decodeFastReply = Schema.decodeUnknownOption(Schema.fromJsonString(FastReply));
const encodeFastRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      t: Schema.Literal("fast"),
      id: Schema.Number,
      enabled: Schema.optional(Schema.Boolean),
    }),
  ),
);
const RewindReply = Schema.Struct({
  t: Schema.Literal("rewound"),
  id: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
type RewindReply = typeof RewindReply.Type;
const decodeRewindReply = Schema.decodeUnknownOption(Schema.fromJsonString(RewindReply));
const encodeRewindRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      t: Schema.Literal("rewind"),
      id: Schema.Number,
      session: Schema.String,
      before: Schema.String,
    }),
  ),
);
const REWIND_REPLY_PREFIX = '{"t":"rewound"';
const REWIND_REPLY_TIMEOUT = "15 seconds";
const FolderNames = Schema.Struct({
  t: Schema.Literal("names"),
  names: Schema.Record(Schema.String, Schema.String),
});
const decodeFolderNames = Schema.decodeUnknownOption(Schema.fromJsonString(FolderNames));
const FOLDER_NAMES_PREFIX = '{"t":"names"';
const SECRET_PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[A-Z])?\$\$/g;

/**
 * Puts folder names back where omp hid them as secrets. omp's own terminal restores every
 * placeholder it draws; T3 stores and syncs what it shows, so any other value stays hidden.
 */
export function restoreFolderNames<A>(value: A, names: Readonly<Record<string, string>>): A {
  const visit = (current: unknown): unknown => {
    if (typeof current === "string") {
      return current.includes("$$")
        ? current.replace(SECRET_PLACEHOLDER, (placeholder) =>
            Object.hasOwn(names, placeholder) ? names[placeholder]! : placeholder,
          )
        : current;
    }
    if (typeof current !== "object" || current === null) return current;
    if (Array.isArray(current)) {
      const next = current.map(visit);
      return next.some((entry, index) => entry !== current[index]) ? next : current;
    }
    let next: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(current)) {
      const restored = visit(entry);
      if (restored !== entry) (next ??= { ...current })[key] = restored;
    }
    return next ?? current;
  };
  return Object.keys(names).length === 0 ? value : (visit(value) as A);
}

const FAST_REPLY_PREFIX = '{"t":"fast"';
const FAST_REPLY_TIMEOUT = "2 seconds";
const FAST_MODE_OPTION_ID = "fastMode";
// Always off here: a new thread must not inherit the paid tier from the last one that used it.
const FAST_MODE_OPTION: AcpSchema.SessionConfigOption = {
  type: "boolean",
  id: FAST_MODE_OPTION_ID,
  name: "Fast Mode",
  category: "model_config",
  currentValue: false,
};

const TOOL_KINDS: Record<string, AcpSchema.ToolKind> = {
  bash: "execute",
  eval: "execute",
  read: "read",
  write: "edit",
  edit: "edit",
  delete: "delete",
  move: "move",
  grep: "search",
  glob: "search",
  web_search: "fetch",
};

interface OmpBridge {
  readonly extensionPath: string;
  readonly socketPath: string;
  readonly scope: Scope.Scope;
  readonly lines: Queue.Queue<string>;
  readonly sockets: Set<NodeNet.Socket>;
  readonly fastReplies: Map<number, Deferred.Deferred<FastReply>>;
  readonly rewindReplies: Map<number, (reply: RewindReply) => void>;
  readonly work: OmpConsumerState;
  nextRequest: number;
  /** Placeholders that stand for part of the thread's own folder path. */
  folderNames: Readonly<Record<string, string>>;
  connected: boolean;
  bound: boolean;
}

interface OmpSessionJobs {
  running: ReadonlyMap<string, BridgeJob>;
  readonly unseen: Map<string, BackgroundWorkReport>;
}

interface OmpConsumerState {
  readonly jobs: Map<string, OmpSessionJobs>;
  /** Direct children seen since their start, keyed by agent id, with their root session. */
  readonly liveChildren: Map<string, string>;
  readonly toolStarts: Map<
    string,
    { readonly title: string; readonly kind: AcpSchema.ToolKind; readonly rawInput: unknown }
  >;
}

function jobReport(job: BridgeJob, settled: BridgeJob | undefined): BackgroundWorkReport {
  const outcome =
    settled?.status === "completed" ||
    settled?.status === "failed" ||
    settled?.status === "cancelled"
      ? settled.status
      : "unknown";
  return job.type === "task"
    ? { kind: "subagent", label: job.label, outcome }
    : { kind: "command", label: job.label, outcome };
}

/** Asks omp for Fast mode on its current model, setting it first when `enabled` is given. */
const requestFast = Effect.fn("OmpBridge.requestFast")(function* (
  bridge: OmpBridge,
  enabled?: boolean,
) {
  if (bridge.sockets.size === 0) return undefined;
  const id = bridge.nextRequest++;
  const reply = yield* Deferred.make<FastReply>();
  bridge.fastReplies.set(id, reply);
  const line = `${encodeFastRequest({ t: "fast", id, ...(enabled === undefined ? {} : { enabled }) })}\n`;
  for (const socket of bridge.sockets) socket.write(line);
  return yield* Deferred.await(reply).pipe(
    Effect.timeoutOption(FAST_REPLY_TIMEOUT),
    Effect.map(Option.getOrUndefined),
    Effect.ensuring(Effect.sync(() => bridge.fastReplies.delete(id))),
  );
});

/** Moves an omp session to just before the prompt stored as entry `before`; false when it did not. */
const requestRewind = Effect.fn("OmpBridge.requestRewind")(function* (
  bridge: OmpBridge,
  session: string,
  before: string,
) {
  if (bridge.sockets.size === 0) return false;
  const id = bridge.nextRequest++;
  const settled = yield* Deferred.make<boolean>();
  // Each main session in the process has a socket, and only the one that holds `session` rewinds.
  let waiting = bridge.sockets.size;
  let reason = "no open session matched";
  bridge.rewindReplies.set(id, (reply) => {
    waiting -= 1;
    reason = reply.error ?? reason;
    if (reply.ok || waiting === 0) Deferred.doneUnsafe(settled, Effect.succeed(reply.ok));
  });
  const line = `${encodeRewindRequest({ t: "rewind", id, session, before })}\n`;
  for (const socket of bridge.sockets) socket.write(line);
  const rewound = yield* Deferred.await(settled).pipe(
    Effect.timeoutOption(REWIND_REPLY_TIMEOUT),
    Effect.map(Option.getOrElse(() => false)),
    Effect.ensuring(Effect.sync(() => bridge.rewindReplies.delete(id))),
  );
  if (!rewound) yield* Effect.logWarning("omp did not rewind its session", { reason });
  return rewound;
});

/** The id of omp's own option, proposed in can1357/oh-my-pi#9080. */
const OMP_NATIVE_FAST_OPTION_ID = "fast";

/**
 * omp has no ACP option for Fast mode, so the runtime offers one and sets it over the bridge.
 * shortcut: temporary; delete this, `requestFast` and `answerFast` once omp ships its own option.
 */
function withFastMode(runtime: Runtime, bridge: OmpBridge): Runtime {
  const supportedByModel = new Map<string, boolean>();
  const getConfigOptions = Effect.gen(function* () {
    const options = yield* runtime.getConfigOptions;
    if (options.some((option) => option.id === OMP_NATIVE_FAST_OPTION_ID)) return options;
    const modelOption = findModelConfigOption(options);
    if (modelOption?.type !== "select") return options;
    const model = modelOption.currentValue;
    let supported = supportedByModel.get(model);
    if (supported === undefined) {
      supported = (yield* requestFast(bridge))?.supported;
      if (supported !== undefined) supportedByModel.set(model, supported);
    }
    return supported === true ? [...options, FAST_MODE_OPTION] : options;
  });
  return {
    ...runtime,
    getConfigOptions,
    setConfigOption: Effect.fn("OmpBridge.setConfigOption")(function* (configId, value, options) {
      if (configId !== FAST_MODE_OPTION_ID) {
        const response = yield* runtime.setConfigOption(configId, value, options);
        const native = yield* runtime.getConfigOptions;
        // omp saves Fast with the session, and mobile leaves an option that is off out of its
        // selection. The model is written first on every configure, so Fast starts off there.
        if (
          findModelConfigOption(native)?.id === configId &&
          !native.some((option) => option.id === OMP_NATIVE_FAST_OPTION_ID)
        ) {
          yield* requestFast(bridge, false);
        }
        return response;
      }
      const enabled = value === true;
      const reply = yield* requestFast(bridge, enabled);
      if (reply?.enabled !== enabled) {
        return yield* AcpErrors.AcpRequestError.invalidParams(
          `omp did not turn Fast mode ${enabled ? "on" : "off"}.`,
        );
      }
      return { configOptions: yield* getConfigOptions };
    }),
  };
}

function withFolderNames(runtime: Runtime, bridge: OmpBridge): Runtime {
  const restore = <A>(value: A) => restoreFolderNames(value, bridge.folderNames);
  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) => handler(restore(notification))),
    handleRequestPermission: (handler) =>
      runtime.handleRequestPermission((request, context) => handler(restore(request), context)),
    handleElicitation: (handler) =>
      runtime.handleElicitation((request, context) => handler(restore(request), context)),
  };
}

/** Prepares one omp launch: the spawn to run and how to tie the started runtime to its bridge. */
export type OmpLaunch = (spawn: AcpSessionRuntime.AcpSpawnInput) => Effect.Effect<
  {
    readonly spawn: AcpSessionRuntime.AcpSpawnInput;
    /** Returns the runtime to use from then on; the bridge is known only by that one. */
    readonly attach: (runtime: Runtime) => Runtime;
  },
  never,
  Scope.Scope
>;

/**
 * One bridge per omp process: T3 writes the extension next to a socket, passes both on the
 * command line, and maps what the extension reports onto the root session's child threads
 * and background roster. Without a connected bridge omp still works from ACP data alone.
 */
export function makeOmpBridgeHost(testHooks?: {
  /** Runs after each bridge message is applied. */
  readonly onHandled?: (type: BridgeMessage["t"]) => Effect.Effect<void>;
}) {
  const bridges = new WeakMap<Runtime, OmpBridge>();

  const open = Effect.fn("OmpBridge.open")(function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
  ) {
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-omp-" });
    const extensionPath = path.join(directory, "t3-bridge.mjs");
    yield* fileSystem.writeFileString(extensionPath, OMP_BRIDGE_EXTENSION_SOURCE);
    // Unix socket only: the fork targets Linux.
    const socketPath = path.join(directory, "bridge.sock");
    const lines = yield* Queue.unbounded<string>();
    const bridge: OmpBridge = {
      extensionPath,
      socketPath,
      scope: yield* Effect.scope,
      lines,
      sockets: new Set(),
      fastReplies: new Map(),
      rewindReplies: new Map(),
      work: { jobs: new Map(), liveChildren: new Map(), toolStarts: new Map() },
      nextRequest: 1,
      folderNames: {},
      connected: false,
      bound: false,
    };
    const server = NodeNet.createServer((socket) => {
      bridge.sockets.add(socket);
      socket.setEncoding("utf8");
      let pending = "";
      socket.on("data", (chunk: string) => {
        pending += chunk;
        let index: number;
        while ((index = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, index);
          pending = pending.slice(index + 1);
          if (line.startsWith(FOLDER_NAMES_PREFIX)) {
            bridge.folderNames = Option.match(decodeFolderNames(line), {
              onNone: () => bridge.folderNames,
              onSome: ({ names }) => names,
            });
            continue;
          }
          // Answered here: the queue has no reader in a status probe, and in a session its
          // reader can be waiting on the caller.
          if (line.startsWith(FAST_REPLY_PREFIX)) {
            const reply = Option.getOrUndefined(decodeFastReply(line));
            const waiting = reply && bridge.fastReplies.get(reply.id);
            if (waiting) Deferred.doneUnsafe(waiting, Effect.succeed(reply));
            continue;
          }
          if (line.startsWith(REWIND_REPLY_PREFIX)) {
            const reply = Option.getOrUndefined(decodeRewindReply(line));
            if (reply) bridge.rewindReplies.get(reply.id)?.(reply);
            continue;
          }
          Queue.offerUnsafe(lines, line);
        }
      });
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        bridge.sockets.delete(socket);
        if (bridge.sockets.size === 0) Queue.offerUnsafe(lines, CLOSED_LINE);
      });
    });
    yield* Effect.acquireRelease(
      Effect.callback<void, Error>((resume) => {
        server.once("error", (error) => resume(Effect.fail(error)));
        server.listen(socketPath, () => resume(Effect.void));
      }),
      () =>
        Effect.sync(() => {
          for (const socket of bridge.sockets) socket.destroy();
          server.close();
        }),
    );
    return bridge;
  });

  const connected = (runtime: Runtime | undefined) =>
    runtime !== undefined && bridges.get(runtime)?.connected === true;

  const publishJobs = Effect.fn("OmpBridge.publishJobs")(function* (
    context: AcpAdapterExtensionContext,
    jobs: Map<string, OmpSessionJobs>,
    sessionId: string,
    message: Extract<BridgeMessage, { readonly t: "jobs" }>,
  ) {
    const state = jobs.get(sessionId) ?? { running: new Map(), unseen: new Map() };
    jobs.set(sessionId, state);
    // omp never wakes itself over ACP. A job that ends during omp's turn is drained into it;
    // one that ends after the turn waits for the next prompt, so T3 sends one.
    const idleSince = message.idleSince;
    if (idleSince === null) state.unseen.clear();
    const running = new Map(message.running.map((job) => [job.id, job] as const));
    for (const [id, job] of state.running) {
      if (running.has(id) || idleSince === null) continue;
      const settled = message.recent.find((recent) => recent.id === id);
      // shortcut: a result omp drains right after its turn ends still gets one extra wake turn; upgrade if omp reports per-job delivery.
      if (settled?.endTime != null && settled.endTime < idleSince) continue;
      state.unseen.set(id, jobReport(job, settled));
    }
    state.running = running;
    const tasks: Array<OrchestrationV2PendingBackgroundTask> = message.running.map((job) => {
      const description = job.label.trim();
      return {
        taskId: job.id,
        kind: job.type === "task" ? "subagent" : "command",
        ...(description.length === 0 ? {} : { description }),
        // omp delivers every job's result and resumes from it, so each one holds the thread.
        awaited: true,
      };
    });
    yield* context.publishBackgroundTasks({ sessionId, tasks });
    if (running.size > 0 || state.unseen.size === 0) return;
    const settled = [...state.unseen];
    state.unseen.clear();
    const labels = settled.flatMap(([, report]) => (report.label ? [report.label] : []));
    yield* context.requestWakeTurn({
      sessionId,
      detail: `Background work finished${labels.length === 0 ? "" : `: ${labels.join(", ")}`}. Continue with its results.`,
      // A task job's card reports its own outcome; omp records an aborted job as failed.
      reports: settled.filter(([, report]) => report.kind !== "subagent"),
    });
  });

  const handle = Effect.fn("OmpBridge.handle")(function* (
    bridge: OmpBridge,
    context: AcpAdapterExtensionContext,
    state: OmpConsumerState,
    message: BridgeMessage,
  ) {
    if (message.t === "hello") {
      bridge.connected = message.version === OMP_BRIDGE_PROTOCOL_VERSION;
      if (!bridge.connected) {
        yield* Effect.logWarning("omp bridge protocol mismatch; using ACP data only", {
          version: message.version,
        });
      }
      return;
    }
    if (message.t === "closed") {
      if (!bridge.connected) return;
      bridge.connected = false;
      // Nothing will report these children again; do not leave the turn waiting on them.
      for (const [agentId, sessionId] of state.liveChildren) {
        yield* context.finishSubagent({
          sessionId,
          childSessionId: `${CHILD_SESSION_PREFIX}${agentId}`,
          status: "failed",
          result: "Lost contact with omp.",
        });
      }
      state.liveChildren.clear();
      state.toolStarts.clear();
      for (const sessionId of state.jobs.keys()) {
        yield* context.publishBackgroundTasks({ sessionId, tasks: [] });
      }
      state.jobs.clear();
      return;
    }
    if (!bridge.connected) return;
    // omp names a main agent after the session it first created, which a loaded or forked
    // session replaces; the runtime's root session is the one T3 knows.
    if (
      message.t === "jobs" ||
      message.t === "prompt" ||
      (message.t === "usage" && message.agent.kind === "main")
    ) {
      if (message.agent.kind !== "main" || !message.agent.id.startsWith(MAIN_AGENT_PREFIX)) return;
      const sessionId = yield* context.rootSessionId;
      if (sessionId === null) return;
      if (message.t === "usage")
        return yield* context.publishContextUsage(sessionId, message.usage);
      if (message.t === "prompt") return yield* context.nameActiveTurn(sessionId, message.id);
      return yield* publishJobs(context, state.jobs, sessionId, message);
    }
    // Cards exist only for direct children of the ACP session; deeper agents show in their parent's rows.
    const parentId = message.agent.parentId;
    if (message.agent.kind !== "sub" || parentId?.startsWith(MAIN_AGENT_PREFIX) !== true) return;
    const sessionId = yield* context.rootSessionId;
    if (sessionId === null) return;
    const childSessionId = `${CHILD_SESSION_PREFIX}${message.agent.id}`;
    if (message.t === "usage")
      return yield* context.publishContextUsage(childSessionId, message.usage);
    if (message.t === "end") {
      state.liveChildren.delete(message.agent.id);
      return yield* context.finishSubagent({
        sessionId,
        childSessionId,
        status: message.status,
        result: message.result,
      });
    }
    state.liveChildren.set(message.agent.id, sessionId);
    if (message.t === "message") {
      return yield* context.injectSessionUpdate({
        sessionId: childSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: message.id,
          content: { type: "text", text: message.text },
        },
      });
    }
    const key = `${message.agent.id}:${message.id}`;
    // The adapter re-derives a row's title from each update, so the end repeats the start's fields.
    const start =
      message.phase === "start"
        ? {
            title: message.title ?? message.name,
            kind: TOOL_KINDS[message.name] ?? "other",
            rawInput: message.args,
          }
        : (state.toolStarts.get(key) ?? {
            title: message.title ?? message.name,
            kind: TOOL_KINDS[message.name] ?? "other",
            rawInput: undefined,
          });
    if (message.phase === "start") state.toolStarts.set(key, start);
    else state.toolStarts.delete(key);
    yield* context.injectSessionUpdate({
      sessionId: childSessionId,
      update:
        message.phase === "start"
          ? { sessionUpdate: "tool_call", toolCallId: message.id, status: "in_progress", ...start }
          : {
              sessionUpdate: "tool_call_update",
              toolCallId: message.id,
              ...start,
              status: message.isError === true ? "failed" : "completed",
              ...(message.output === undefined || message.output.length === 0
                ? {}
                : {
                    content: [{ type: "content", content: { type: "text", text: message.output } }],
                  }),
            },
    });
  });

  const consume = (bridge: OmpBridge, context: AcpAdapterExtensionContext) =>
    Queue.take(bridge.lines).pipe(
      Effect.flatMap((line) =>
        Option.match(decodeBridgeLine(line), {
          onNone: () => Effect.void,
          onSome: (message) =>
            handle(
              bridge,
              context,
              bridge.work,
              restoreFolderNames(message, bridge.folderNames),
            ).pipe(Effect.andThen(testHooks?.onHandled?.(message.t) ?? Effect.void)),
        }),
      ),
      Effect.catchCause((cause) => Effect.logWarning("omp bridge message failed", { cause })),
      Effect.forever,
    );

  return {
    /** Opens a bridge for one omp launch; it closes with the launch scope. Without it omp still starts. */
    launch:
      (fileSystem: FileSystem.FileSystem, path: Path.Path): OmpLaunch =>
      (spawn) =>
        open(fileSystem, path).pipe(
          Effect.map((bridge) => ({
            spawn: {
              ...spawn,
              args: [...spawn.args, "--extension", bridge.extensionPath],
              env: { ...spawn.env, [OMP_BRIDGE_SOCKET_ENV]: bridge.socketPath },
            },
            attach: (runtime: Runtime) => {
              const attached = withFolderNames(withFastMode(runtime, bridge), bridge);
              bridges.set(attached, bridge);
              return attached;
            },
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("omp bridge unavailable; using ACP data only", { cause }).pipe(
              Effect.as({ spawn, attach: (runtime: Runtime) => runtime }),
            ),
          ),
        ),
    connected,
    registerExtensions: (context: AcpAdapterExtensionContext) => {
      const bridge = bridges.get(context.runtime);
      if (bridge === undefined || bridge.bound) return Effect.void;
      bridge.bound = true;
      return consume(bridge, context).pipe(Effect.forkIn(bridge.scope), Effect.asVoid);
    },
    extractSubagentUpdate: (tool: AcpToolCallState, runtime?: Runtime) =>
      extractOmpSubagentUpdates(tool, connected(runtime)),
    omitsToolRow: (tool: AcpToolCallState, runtime: Runtime) =>
      omitsOmpToolRow(tool, connected(runtime)),
    rewindSession: (input: {
      readonly runtime: Runtime;
      readonly sessionId: string;
      readonly nativeTurnId: string;
    }) => {
      const bridge = bridges.get(input.runtime);
      return bridge === undefined
        ? Effect.succeed(false)
        : requestRewind(bridge, input.sessionId, input.nativeTurnId);
    },
    runningSubagentSessions: (input: { readonly runtime: Runtime; readonly sessionId: string }) => {
      const bridge = bridges.get(input.runtime);
      if (bridge?.connected !== true) return undefined;
      const agentIds = new Set<string>();
      for (const [agentId, sessionId] of bridge.work.liveChildren) {
        if (sessionId === input.sessionId) agentIds.add(agentId);
      }
      // A queued child has sent nothing yet, and a finished one that omp woke has no running card.
      // The label is the agent id; omp suffixes the job id when an earlier job had it.
      for (const job of bridge.work.jobs.get(input.sessionId)?.running.values() ?? []) {
        if (job.type === "task") agentIds.add(job.label);
      }
      return [...agentIds].map((agentId) => `${CHILD_SESSION_PREFIX}${agentId}`);
    },
    stopSubagent: (input: { readonly runtime: Runtime; readonly childSessionId: string }) =>
      Effect.sync(() => {
        const bridge = bridges.get(input.runtime);
        if (bridge?.connected !== true || !input.childSessionId.startsWith(CHILD_SESSION_PREFIX)) {
          return false;
        }
        const line = `${encodeCancel({
          t: "cancel",
          agentId: input.childSessionId.slice(CHILD_SESSION_PREFIX.length),
        })}\n`;
        for (const socket of bridge.sockets) socket.write(line);
        return bridge.sockets.size > 0;
      }),
  };
}
