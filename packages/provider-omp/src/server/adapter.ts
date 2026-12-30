import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import {
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderAdapterDriver,
  ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { readAgentDevenv } from "@t3tools/provider-core/server/agentProcessEnvironment";
import {
  providerMessageTextWithAttachmentPaths,
  isProviderNativeImageAttachment,
} from "@t3tools/provider-core/server/attachmentPrompt";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { withCommandsOnFirstUse } from "@t3tools/provider-core/server/mcpSession";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { AgentScope, createScopeStopper, trackAgentProcess } from "@t3tools/shared/AgentScope";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { PROVIDER_OUTAGE_CODE } from "@t3tools/shared/usageLimits";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { OmpSettings } from "../settings.ts";
import { makeOmpActivity, type OmpActivity } from "./activity.ts";
import {
  accountPrompt,
  hasAccountCommand,
  type OmpAccount,
  RESEND_PROMPT,
  selectedAccount,
} from "./account.ts";
import { OMP_PROVIDER as driver, OmpProviderCapabilities as capabilities } from "./capabilities.ts";
import { makeOmpDialogs } from "./dialogs.ts";
import {
  goalOf,
  ompGoalPrompt,
  readOmpGoal,
  runningLoopNotice,
  waitingLoopNotice,
} from "./goals.ts";
import { firstDiscarded, nativeRef, readBranch, readSessionId, readSnapshot } from "./history.ts";
import {
  decodeOmpApprovals,
  decodeOmpNestedCall,
  decodeOmpUsageReport,
  OMP_APPROVALS_STATUS_KEY,
  OMP_CALL_STATUS_KEY,
  OMP_USAGE_STATUS_KEY,
  prepareOmpIntegration,
} from "./integration.ts";
import {
  activeModel,
  applyOmpModel,
  followedSelection,
  ompForkArgs,
  ompLaunchArgs,
  selectedModel,
} from "./launch.ts";
import { captureOmpMcpApp, makeOmpMcpApps, type OmpToolPolicy } from "./mcpApps.ts";
import { makeOmpMcpSignIn } from "./mcpSignIn.ts";
import { makeOmpFrameLog } from "./nativeLogging.ts";
import { decodeOmpPlan, OMP_PLAN_COMMAND, OMP_PLAN_STATUS_KEY, readPlanPrompt } from "./plan.ts";
import { field, makeOmpConnection, num, str, OmpRpcError } from "./rpc.ts";
import { decodeOmpShellJobs, OMP_SHELL_JOBS_STATUS_KEY } from "./shellJobs.ts";
import { type OmpCommands, parseOmpCommands } from "./status.ts";

export type OmpAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost
  | McpProviderSessions.McpProviderSessions;

type Thread = OrchestrationV2ProviderThread;
type Frame = Record<string, unknown>;
/** What the user did in the thread's app panels, as the apps describe it. */
type AppNotes = NonNullable<Adapter.ProviderAdapterTurnInput["appContext"]>;
interface ActiveTurn {
  input: Adapter.ProviderAdapterTurnInput;
  turn: OrchestrationV2ProviderTurn;
  activity: OmpActivity;
  scope: Scope.Closeable;
  /**
   * Requests omp has not reported on yet, in send order. `steer` is null for the turn's own.
   * `resume` gets no `prompt_result`, so `untilYield` keeps it until the run it started yields.
   */
  pending: Map<
    string,
    {
      readonly steer: MessageId | null;
      read: boolean;
      readonly untilYield?: true;
      readonly notes?: AppNotes;
    }
  >;
  /** `id` is null while a run of omp's own goes on, which the command would abort. */
  compaction: { readonly body: Frame; id: string | null; started: boolean } | null;
  /** While omp has not answered T3's `/plan on`. `begin` then sends what the turn is for. */
  entering: {
    readonly id: string;
    readonly begin: (busy: boolean) => Effect.Effect<void, OmpRpcError>;
    output?: string;
  } | null;
  head: string | null;
  /** The turn's run does not begin with a prompt: omp started it, or it continues the last one. */
  adopted: boolean;
  running: boolean;
  /** Plan mode still has to come back, so omp being outside it does not mean the user left it. */
  planPending: boolean;
  stopping: boolean;
  interrupted: boolean;
  failure?: OrchestrationV2ProviderFailure;
}

/** The one command that ends omp's background jobs. An abort leaves them running. */
const KILL_JOBS = "/jobs kill all";

/** omp aborts a running turn for these, and answers them before the compaction ends. */
const COMPACT_COMMAND = /^\s*\/(?:compact|handoff)(?:\s|$)/u;

const PLAN_COMMAND = /^\s*\/plan(?:\s|$)/u;
const PLAN_OFF_COMMAND = /^\s*\/plan\s+off\s*$/iu;
// Clients cut a notice after one line.
const PLAN_MODE_ON = "Plan mode is on, so omp changes no files.";
const PLAN_MODE_EXIT = "Send /plan off to leave it.";

/** omp cannot open the session on the model it was asked, or saved, to use. */
const isModelUnusable = (cause: { readonly _tag: string }) =>
  cause._tag === "OmpRpcError" &&
  /^(?:Could not restore model|Model not found:|No API key for)/u.test(str(cause, "detail") ?? "");

/** The agent finished its turn. omp also ends a run it goes on with itself, such as a retry. */
const yields = (event: Frame) =>
  event["type"] === "agent_end" &&
  (typeof event["yielded"] === "boolean" ? event["yielded"] : event["isTerminal"] !== false);

/** omp recorded something the user wrote. A `/skill:` prompt is a custom message. */
const recordsUserPrompt = (event: Frame) => {
  const message = field(event, "message");
  if (event["type"] !== "message_end" || field(message, "synthetic") === true) return false;
  const attribution = str(message, "attribution");
  return str(message, "role") === "user"
    ? attribution !== "agent"
    : str(message, "customType") === "skill-prompt" && attribution === "user";
};

/** omp writes a session's file once the session holds a reply. */
const hasReply = (messages: ReadonlyArray<{ readonly role: string }>) =>
  messages.some(({ role }) => role === "assistant");

/** The run T3 starts to show what omp already did by itself. */
const isContinuation = ({ message }: Adapter.ProviderAdapterTurnInput) =>
  message.createdBy === "agent" && message.creationSource === "provider";

/** A subagent's model call, which adds to the usage of the turn that started the subagent. */
const isSubagentReply = (event: Frame) => {
  const inner = field(event["payload"], "event");
  return (
    event["type"] === "subagent_event" &&
    str(inner, "type") === "message_end" &&
    str(field(inner, "message"), "role") === "assistant"
  );
};

const protocolError = (detail: string, cause?: unknown) =>
  new Adapter.ProviderAdapterProtocolError({ driver, detail, cause });
const asProtocolError = (cause: OmpRpcError) => protocolError(cause.message, cause);
const promptFailure = (error: unknown, now: DateTime.Utc) => {
  const message =
    typeof error === "string"
      ? error
      : (str(error, "message") ?? "omp could not complete the prompt");
  const status = num(error, "httpStatus");
  const limited =
    status === 429 ||
    /\b429\b|usage.?limit|rate.?limit|quota exceeded|too many requests/iu.test(message);
  const outage =
    !limited &&
    ([502, 503, 504, 529].includes(status ?? 0) ||
      /\b(?:server_is_overloaded|stream_incomplete)\b/.test(message));
  const retryMs = Number(/\bretry-after-ms=(\d{1,10})\b/.exec(message)?.[1]);
  return makeProviderFailure({
    message,
    quotedFrom: "omp",
    code: outage ? PROVIDER_OUTAGE_CODE : str(error, "code"),
    ...(limited || outage
      ? {
          class: "usage_limit" as const,
          resetAt: Number.isFinite(retryMs)
            ? DateTime.formatIso(DateTime.add(now, { milliseconds: retryMs }))
            : null,
        }
      : {}),
    retryable: limited || outage || field(error, "retryable") === true,
  });
};

const create = Effect.fn("OmpAdapterDriver.create")(function* (
  options: ProviderAdapterDriverCreateInput<OmpSettings> & {
    /** Called with every list of commands and skills a session in `cwd` reports. */
    readonly onCommands?: (cwd: string, commands: OmpCommands) => Effect.Effect<void>;
  },
) {
  const { instanceId, config } = options;
  const { native: nativeLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const host = yield* ProviderHost.ProviderHost;
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const continuations = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const agentScope = yield* AgentScope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* mergeProviderInstanceEnvironment(
    options.environment,
    yield* HostProcess.Environment,
  );

  const openSession = Effect.fn("Omp.openSession")(
    function* (input: Adapter.ProviderAdapterOpenSessionInput) {
      const { threadId, providerSessionId, runtimePolicy } = input;
      const scope = yield* Effect.scope;
      const cwd = runtimePolicy.cwd ?? host.paths.cwd;
      const environment = {
        ...env,
        ...Adapter.runtimePolicyEnvironment(runtimePolicy),
        T3CODE_THREAD_ID: threadId,
      };
      const args = yield* ompLaunchArgs(config);
      const mcpSession = yield* withCommandsOnFirstUse(yield* sessions.read(threadId), {
        agent: "omp",
        cwd,
        environment,
      });
      const integration = yield* prepareOmpIntegration({
        cacheDir: host.paths.providerStatusCacheDir,
        environment,
        mcpSession,
        runtimeMode: runtimePolicy.runtimeMode,
        folders: runtimePolicy,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const launch = yield* agentScope.wrap({
        command: config.binaryPath || "omp",
        args: [...args, ...integration.args],
        env: integration.env,
        name: "omp",
        threadId,
      });
      const unit = launch.unit;
      const stopper = createScopeStopper(agentScope, unit);
      yield* Effect.addFinalizer(() => stopper.stop());
      const connection = yield* makeOmpConnection({
        command: launch.command,
        args: launch.args,
        env: integration.env,
        cwd,
        ...(nativeLogger ? { log: makeOmpFrameLog(nativeLogger, threadId) } : {}),
        hold: (pid) =>
          unit
            ? agentScope.hold(unit, pid)
            : trackAgentProcess(agentScope, scope, pid, "omp", threadId),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      yield* Effect.addFinalizer(() => Effect.sync(stopper.beginTeardown));
      if (host.trackAgent)
        yield* Effect.acquireRelease(Effect.sync(host.trackAgent), (release) =>
          Effect.sync(release),
        );
      const events = yield* Queue.unbounded<
        Adapter.ProviderAdapterEvent,
        Adapter.ProviderAdapterError | Cause.Done
      >();
      const emit = (event: Adapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const lock = yield* Semaphore.make(1);
      const createdAt = yield* DateTime.now;
      let session: OrchestrationV2ProviderSession = {
        id: providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities,
        createdAt,
        updatedAt: createdAt,
        lastError: null,
      };
      let active: ActiveTurn | null = null;
      let last: ActiveTurn | null = null;
      /** omp's last report on the session in `file`. */
      let usage: { readonly file: string; readonly snapshot: ThreadTokenUsageSnapshot } | undefined;
      /** Finished turns whose jobs or subagents still run. */
      const lingering = new Set<ActiveTurn>();
      /** What a run omp started by itself did before its T3 turn began. */
      let wake: { readonly frames: Array<Frame> } | null = null;
      /** Background work that ended since the last turn, to name in the next continuation. */
      let ended: Array<BackgroundWorkReport> = [];
      /** The last work that ended after its turn, until omp wakes up with the result. */
      let delivering: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [];
      /** Commands started with `&` that still run. No turn owns them: omp reports only the list. */
      let shellJobs: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [];
      /** What the agent said about its running work, by task id. */
      const marks = new Map<string, { awaited: boolean; needsUserAction: boolean }>();
      /** Jobs the user stopped, which no later run is about. */
      const stoppedJobs = new Set<string>();
      const shownPages = new Set<string>();
      const proposal: Parameters<typeof makeOmpActivity>[0]["proposal"] = {};
      /** T3 turned plan mode on, for the thread's own mode. omp leaves it with the transcript. */
      let plansForT3 = false;
      /** A rewind can have dropped the row that says so, while plan mode itself stays on. */
      let planRowDropped = false;
      /** T3's extension, which hides secrets in a plan, is there. */
      let readsPlans = false;
      /** omp's approval rules by server and tool, once it reported them. */
      let policies: ReadonlyMap<string, OmpToolPolicy> = new Map();
      /** The app notes in the conversation, by key. */
      const readNotes = new Map<string, string>();
      const mcpApps = mcpSession
        ? yield* makeOmpMcpApps(mcpSession, (server, tool) =>
            policies.get(`${server}\0${tool}`),
          ).pipe(Effect.provide(FetchHttpClient.layer))
        : undefined;
      /** False while omp works, or will on its own once a job reports. */
      let settled = true;
      let ignoredOutputs = 0;
      /** The extra folders T3 gave the open session. */
      let folders = runtimePolicy.workspace?.extraRoots ?? [];
      /** The pick omp runs with, and omp's state right after it took it. */
      let selection = input.modelSelection;
      let applied: unknown;
      /** The hub account omp's requests ask for. */
      let account: OmpAccount | undefined;
      /** A retry moved omp to another model for now. */
      let fellBack = false;
      /** When the usage limit omp works past resets, until the thread hears how that ended. */
      let limitResetsAt: number | undefined;
      let goal: OrchestrationV2ProviderGoal | null = null;
      /** omp's loop: a prompt it sends again after every yield. */
      let loop: unknown;
      /** The last run of omp's own was announced as one of a loop. */
      let announcedLoop = false;
      let sessionName: string | undefined;
      /** A session another process kept through the whole wait. The server retries the turn itself. */
      let heldFile: string | undefined;
      let loaded: Thread | undefined;
      let skills: Set<string> | undefined;
      let sequence = 0;
      const dialogs = yield* makeOmpDialogs({
        connection,
        providerSessionId,
        emit,
        turn: () => active?.input ?? null,
        ordinal: (id) => active!.activity.ordinal(id),
        toolNode: (id) => active?.activity.toolNode(id),
        readPlan: (id, file) =>
          readsPlans
            ? connection
                .send({
                  type: "prompt",
                  id: `plan-text-${++sequence}`,
                  streamingBehavior: "steer",
                  message: readPlanPrompt(id, file),
                })
                .pipe(Effect.as(true))
            : Effect.succeed(false),
        showPlan: (id, markdown) => active?.activity.showPlan(id, markdown) ?? Effect.void,
        planApproved: Effect.suspend(() => {
          const { plan } = proposal;
          proposal.plan = undefined;
          return (
            plan
              ? emit({ type: "plan.updated", driver, plan: { ...plan, status: "completed" } })
              : Effect.void
          ).pipe(Effect.andThen(setUserPlans(false)));
        }),
      }).pipe(Effect.provideService(IdAllocator.IdAllocatorV2, ids));
      const mcpServers = yield* makeOmpMcpSignIn(connection);
      /** Settings lists what did not start, once a turn has made the thread one it can sign in from. */
      const reportMcpServers = Effect.fnUntraced(function* () {
        const turn = active ?? last;
        if (!turn || !loaded) return;
        const { threadId } = turn.input;
        for (const [name, status] of mcpServers.takeStatuses()) {
          const gateway = status
            ? (yield* sessions.read(threadId))?.gatewaySignInRequired
            : undefined;
          const signIn = status?.needsSignIn || (gateway !== undefined && (yield* gateway(name)));
          yield* sessions.reportStartup(
            threadId,
            instanceId,
            name,
            status && {
              canDisable: false,
              ...(signIn ? { signIn: { threadId, providerThreadId: loaded.id } } : {}),
            },
          );
        }
      });
      // omp killed inside a tool call saves a turn that model providers can refuse on resume, so
      // let it record the abort first.
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => (active || wake ? abort(2000) : Effect.void)).pipe(
          Effect.ignore,
          Effect.andThen(dialogs.cancel),
        ),
      );
      const updateSession = Effect.fn("Omp.updateSession")(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_session.updated", driver, providerSession: session });
      });
      const setStartupPhase = Effect.fn("Omp.setStartupPhase")(function* (phase?: string) {
        const { startupPhase: _previous, ...rest } = session;
        session = {
          ...rest,
          ...(phase === undefined ? {} : { startupPhase: phase }),
          updatedAt: yield* DateTime.now,
        };
        yield* emit({ type: "provider_session.updated", driver, providerSession: session });
      });
      const running = () =>
        [...lingering].flatMap(({ activity }) => activity.pendingBackgroundTasks());
      const listed = () => [
        ...running(),
        ...(active?.activity.pendingBackgroundTasks() ?? []),
        ...shellJobs,
      ];
      const marked = (task: OrchestrationV2PendingBackgroundTask, waits: boolean) => {
        const mark = marks.get(task.taskId);
        return {
          ...task,
          ...((mark?.awaited ?? waits) ? { awaited: true as const } : {}),
          ...(mark?.needsUserAction ? { needsUserAction: true as const } : {}),
        };
      };
      const roster = () => [
        // omp goes on by itself with the result of all of these, for as long as it has not settled.
        ...[...running(), ...delivering].map((task) => marked(task, !settled || wake !== null)),
        // It does not for these, but the thread is not done while they run.
        ...shellJobs.map((task) => marked(task, true)),
      ];
      const updateThread = Effect.fn("Omp.updateThread")(function* (
        thread: Thread,
        sessionScoped = false,
      ) {
        loaded = {
          ...thread,
          ...(usage && usage.file === thread.nativeThreadRef?.nativeId
            ? { contextUsage: usage.snapshot }
            : {}),
          goal,
          pendingBackgroundTasks: roster(),
          // The server keeps the usage of the newer of two updates, and a report can follow the
          // turn's last one within a millisecond.
          updatedAt: DateTime.max(
            yield* DateTime.now,
            DateTime.add(loaded?.updatedAt ?? thread.updatedAt, { milliseconds: 1 }),
          ),
        };
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: loaded,
          ...(sessionScoped ? { sessionScoped } : {}),
        });
      });
      /** Whether the user turned plan mode on. Saved with the thread, since omp forgets it. */
      const userPlans = () => loaded?.nativeMetadata?.ompPlanMode === "user";
      const setUserPlans = Effect.fn("Omp.setUserPlans")(function* (on: boolean) {
        if (!loaded || on === userPlans()) return;
        const { ompPlanMode: _previous, ...rest } = loaded.nativeMetadata ?? {};
        yield* updateThread({
          ...loaded,
          nativeMetadata: on ? { ...rest, ompPlanMode: "user" } : rest,
        });
      });
      /** Follows a `/plan` of the user's, or the end of plan mode, from omp's state. */
      const followPlanMode = Effect.fn("Omp.followPlanMode")(function* (
        { activity }: ActiveTurn,
        live: unknown,
      ) {
        const on = field(live, "planModeEnabled") === true;
        if (!on) plansForT3 = false;
        const byUser = on && !plansForT3;
        if (byUser && (planRowDropped || !userPlans()))
          yield* activity.handle({
            type: "notice",
            message: `${PLAN_MODE_ON} ${PLAN_MODE_EXIT}`,
          });
        planRowDropped = false;
        yield* setUserPlans(byUser);
      });
      const updateTurn = ({ input: { threadId }, turn }: ActiveTurn) =>
        emit({ type: "provider_turn.updated", driver, threadId, providerTurn: turn });
      const recordUsage = Effect.fnUntraced(function* (event: Frame) {
        const report = Option.getOrUndefined(decodeOmpUsageReport(event["statusText"]));
        if (!report) return;
        const { agent, file, compacted = false } = report;
        if (agent !== undefined) {
          for (const turn of new Set([active, ...[...lingering].reverse(), last]))
            if (turn && (yield* turn.activity.reportAgentUsage(agent, report.usage))) return;
          return;
        }
        if (file === undefined) return;
        const isLoaded = file === loaded?.nativeThreadRef?.nativeId;
        const previous =
          usage?.file === file ? usage.snapshot : isLoaded ? loaded?.contextUsage : undefined;
        const lastModelRequest =
          report.usage.lastModelRequest ?? (compacted ? undefined : previous?.lastModelRequest);
        usage = {
          file,
          snapshot: { ...report.usage, ...(lastModelRequest ? { lastModelRequest } : {}) },
        };
        if (active) {
          yield* active.activity.measureContext(report.usage, compacted);
          active.turn = { ...active.turn, ...active.activity.usage() };
          yield* updateTurn(active);
        }
        // Before a thread's first turn here, and while a run of omp's own waits for its turn, the
        // server is writing this thread. The start of that turn sends the report.
        if (loaded && isLoaded && (active || (last && !wake))) yield* updateThread(loaded, !active);
      });
      const releaseIfDone = (turn: ActiveTurn) =>
        turn.activity.pendingBackgroundTasks().length === 0 && lingering.delete(turn)
          ? Scope.close(turn.scope, Exit.void)
          : Effect.void;
      const publishRoster = Effect.fnUntraced(function* () {
        // omp uses the id of an ended job again.
        const known = new Set(listed().map(({ taskId }) => taskId));
        for (const taskId of marks.keys()) if (!known.has(taskId)) marks.delete(taskId);
        if (!loaded) return;
        const tasks = roster();
        const previous = loaded.pendingBackgroundTasks ?? [];
        if (
          tasks.length !== previous.length ||
          tasks.some(
            ({ taskId, awaited, needsUserAction }, index) =>
              taskId !== previous[index]?.taskId ||
              awaited !== previous[index].awaited ||
              needsUserAction !== previous[index].needsUserAction,
          )
        )
          yield* updateThread(loaded);
      });
      /** Follows the work of finished turns. A running turn reads a result itself. */
      const publishEnded = Effect.fnUntraced(function* () {
        const live = new Set(
          [...running(), ...delivering, ...shellJobs].map(({ taskId }) => taskId),
        );
        const gone = (loaded?.pendingBackgroundTasks ?? []).filter(
          ({ taskId }) => !live.has(taskId),
        );
        if (!active && !settled && !roster().some(({ awaited }) => awaited)) delivering = gone;
        for (const task of gone) {
          if (stoppedJobs.delete(task.taskId) || active) continue;
          ended.push(
            task.kind === "subagent"
              ? {
                  kind: "subagent",
                  label: task.description,
                  childThreadId: task.childThreadId,
                  outcome: "unknown",
                }
              : {
                  kind: "command",
                  label: task.description ?? task.command,
                  outcome: "unknown",
                },
          );
        }
        yield* publishRoster();
      });
      const endBackground = Effect.fn("Omp.endBackground")(function* (
        status: "cancelled" | "interrupted",
      ) {
        delivering = [];
        shellJobs = [];
        for (const turn of lingering) {
          yield* turn.activity.stopBackground(status);
          yield* releaseIfDone(turn);
        }
      });
      let liveFile: string | undefined;
      const state = () => connection.request({ type: "get_state" });
      const silently = (message: string) =>
        Effect.suspend(() => {
          ignoredOutputs += 1;
          return connection.request({ type: "prompt", message });
        });
      const setFolders = Effect.fn("Omp.setFolders")(function* (
        next: ReadonlyArray<string>,
        held: ReadonlyArray<string>,
      ) {
        for (const root of held) if (!next.includes(root)) yield* silently(`/remove-dir "${root}"`);
        for (const root of next) if (!held.includes(root)) yield* silently(`/add-dir "${root}"`);
        folders = next;
      });
      const transition = Effect.fn("Omp.transition")(function* (record: Frame) {
        // omp ends the jobs of a session it leaves, but lets these run on out of its reach.
        if (record["type"] !== "navigate_tree" && shellJobs.length) yield* silently(KILL_JOBS);
        const result = yield* connection.request(record);
        if (field(result, "cancelled") !== false || field(result, "aborted") === true)
          return yield* protocolError("omp cancelled the session change");
        // What omp reports from here on is not about a turn of the conversation it left.
        last = null;
        readNotes.clear();
        usage = undefined;
        // omp ends the jobs of a session it leaves, without a frame for each.
        if (record["type"] !== "navigate_tree") {
          wake = null;
          plansForT3 = false;
          proposal.plan = undefined;
          yield* endBackground("cancelled");
          yield* publishRoster();
          // `--add-dir` reaches only the session omp started with.
          yield* setFolders(folders, []);
        }
        const live = yield* state();
        liveFile = str(live, "sessionFile");
        sessionName = str(live, "sessionName");
        goal = goalOf(live);
      });
      /** Opens a session by its file, or by its id: that is what T3 stored while omp ran over ACP. */
      const switchTo = Effect.fn("Omp.switchTo")(function* (
        session: string,
        picked: ModelSelection,
      ) {
        const isFile = path.isAbsolute(session);
        const inUse = new Adapter.ProviderAdapterThreadInUseError({
          driver,
          providerThreadId: ids.derive.providerThread({ driver, nativeThreadId: session }),
          detail:
            "This conversation is open in another omp process, such as a terminal. Close it there, then send your message again.",
          cause: protocolError("Another process holds the omp session"),
        });
        const id = isFile
          ? yield* readSessionId(session).pipe(Effect.provideService(FileSystem.FileSystem, fs))
          : session;
        const isHeld = connection.request({ type: "get_session_lease", sessionIds: [id] }).pipe(
          Effect.map((lease) => {
            const held = field(lease, "held");
            return Array.isArray(held) && held.includes(id);
          }),
          Effect.orElseSucceed(() => false),
        );
        // omp goes on in a full copy of a session another process holds. A process that just ended
        // takes a moment to let go of it.
        for (let tries = 0; id !== undefined && (yield* isHeld); tries += 1) {
          if (tries === 20 || heldFile === session) {
            heldFile = session;
            return yield* inUse;
          }
          yield* Effect.sleep("100 millis");
        }
        heldFile = undefined;
        const open = (model?: { readonly provider: string; readonly modelId: string }) =>
          transition({
            type: "switch_session",
            ...(isFile ? { sessionPath: session } : { sessionId: session }),
            ...model,
          });
        // omp refuses a session whose saved model is gone. The next turn sets its model anyway.
        yield* setStartupPhase("resume");
        yield* open().pipe(
          Effect.catchIf(isModelUnusable, () => open(selectedModel(picked, baseline))),
          Effect.catchIf(isModelUnusable, () => open(activeModel(baseline))),
          Effect.ensuring(setStartupPhase(undefined)),
        );
        if (isFile && liveFile !== session) return yield* inUse;
        // omp also pauses a goal it finds at its start, but not one in a session it changes to.
        if (goal?.status === "active") yield* pauseGoal;
      });
      const pauseGoal = Effect.suspend(() =>
        connection.request({ type: "goal", op: "pause" }),
      ).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            goal = readOmpGoal(field(result, "goal"));
          }),
        ),
      );
      /** omp saves a move only with its next entry. Clearing `dropped`'s label adds one. */
      const navigate = Effect.fn("Omp.navigate")(function* (entryId: string, dropped: string) {
        yield* transition({ type: "navigate_tree", entryId, summarize: false });
        yield* connection.request({ type: "set_label", entryId: dropped });
      });
      const rewindBefore = Effect.fn("Omp.rewindBefore")(function* (entryId: string) {
        const { messages } = yield* readBranch(connection);
        const index = messages.findIndex((message) => message.id === entryId);
        // omp drops a user message it is sent to, but keeps any other. A turn it started
        // itself begins with one of those, so go to the message before it.
        const target = messages[index]?.role === "user" ? messages[index] : messages[index - 1];
        if (!target || (target.id !== entryId && target.role === "user"))
          return yield* protocolError("The point to go back to is not on this omp branch");
        yield* navigate(target.id, entryId);
      });
      const applySelection = Effect.fn("Omp.applySelection")(function* (picked: ModelSelection) {
        const next = selectedAccount(picked);
        const moves = next?.provider !== account?.provider || next?.account !== account?.account;
        // Without T3's extension omp would send its command to the model as a message.
        const commands =
          (moves || picked.model !== selection.model) &&
          hasAccountCommand(yield* connection.request({ type: "get_available_commands" }));
        if (moves) {
          if (!commands)
            return yield* new OmpRpcError({
              operation: "set_account",
              detail: "omp did not load T3's extension, which picks the account",
            });
          yield* connection.request({
            type: "prompt",
            streamingBehavior: "steer",
            message: accountPrompt(next),
          });
        }
        applied = yield* applyOmpModel(connection, picked, baseline, moves);
        if (commands)
          yield* connection.request({
            type: "prompt",
            streamingBehavior: "steer",
            message: RESEND_PROMPT,
          });
        account = next;
        selection = picked;
        fellBack = false;
      });
      /** Moves T3's picker along with a change made in omp, such as by `/model`. */
      const followSelection = Effect.fn("Omp.followSelection")(function* (
        threadId: ThreadId,
        live: unknown,
      ) {
        if (fellBack || applied === undefined) return;
        const followed = followedSelection(selection, applied, live);
        applied = live;
        if (!followed) return;
        const { selection: next, ...change } = followed;
        selection = next;
        session = { ...session, model: next.model };
        yield* emit({
          type: "thread_model_selection.updated",
          driver,
          threadId,
          instanceId,
          ...change,
        });
      });
      const applyTitle = Effect.fn("Omp.applyTitle")(
        function* (title: string) {
          const name = title.trim();
          if (!name || name === sessionName) return;
          yield* connection.request({ type: "set_session_name", name });
          sessionName = name;
        },
        Effect.ignore({ log: true }),
      );
      const freshThread = Effect.fn("Omp.freshThread")(function* (
        appThreadId: ThreadId,
        file: string,
      ) {
        const now = yield* DateTime.now;
        return {
          id: ids.derive.providerThread({ driver, nativeThreadId: file }),
          driver,
          providerInstanceId: instanceId,
          providerSessionId,
          appThreadId,
          ownerNodeId: null,
          nativeThreadRef: nativeRef(file),
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          createdAt: now,
          updatedAt: now,
        } satisfies Thread;
      });
      const setSteer = (
        current: ActiveTurn,
        messageId: MessageId,
        status: "pending" | "completed" | "cancelled",
        atPromptStart = false,
      ) =>
        emit({
          type: "steer.updated",
          driver,
          threadId: current.input.threadId,
          runId: current.input.runId,
          messageId,
          status,
          ...(atPromptStart ? { atPromptStart: true } : {}),
        });
      const finish = Effect.fn("Omp.finish")(function* (current: ActiveTurn, broken = false) {
        const { input: turnInput, turn, activity } = current;
        const completedAt = yield* DateTime.now;
        const lastError = activity.failure();
        const failure = current.interrupted
          ? undefined
          : (current.failure ?? (lastError ? promptFailure(lastError, completedAt) : undefined));
        const status = current.interrupted ? "interrupted" : failure ? "failed" : "completed";
        yield* dialogs.cancel;
        for (const { steer, read } of current.pending.values())
          if (steer && !read) yield* setSteer(current, steer, "cancelled");
        const loopNotice = current.interrupted ? undefined : waitingLoopNotice(loop);
        if (loopNotice) yield* activity.handle({ type: "notice", message: loopNotice });
        yield* activity.finish(status === "interrupted" ? "cancelled" : status);
        if (broken || current.stopping)
          yield* activity.stopBackground(broken ? "interrupted" : "cancelled");
        lingering.add(current);
        yield* releaseIfDone(current);
        const live = broken
          ? undefined
          : yield* state().pipe(Effect.orElseSucceed(() => undefined));
        if (live) {
          yield* followSelection(turnInput.threadId, live);
          if (!current.planPending) yield* followPlanMode(current, live);
        }
        const thread = loaded ?? turnInput.providerThread;
        limitResetsAt = num(field(live, "usageLimit"), "resetsAtSec") ?? limitResetsAt;
        const file = str(live, "sessionFile") ?? thread.nativeThreadRef?.nativeId;
        const nativeThreadRef = file ? nativeRef(file) : thread.nativeThreadRef;
        if (file) liveFile = file;
        const sameFile = file === thread.nativeThreadRef?.nativeId;
        const since = sameFile ? current.head : undefined;
        const branch = broken
          ? undefined
          : yield* readBranch(connection, since ?? undefined).pipe(
              Effect.orElseSucceed(() => undefined),
            );
        // An adopted run begins with the agent's own messages.
        const first = sameFile
          ? branch?.messages.find((message) => current.adopted || message.role === "user")
          : undefined;
        const turnUsage = activity.usage();
        const maxTokens =
          num(field(live, "contextUsage"), "contextWindow") ??
          num(field(live, "model"), "contextWindow");
        current.turn = {
          ...turn,
          ...turnUsage,
          ...(turnUsage.tokenUsage && maxTokens
            ? { tokenUsage: { ...turnUsage.tokenUsage, maxTokens } }
            : {}),
          ...(nativeThreadRef ? { nativeThreadRef } : {}),
          nativeTurnRef: first
            ? nativeRef(first.id)
            : branch && !branch.messages.length
              ? null
              : turn.nativeTurnRef,
          status,
          completedAt,
        };
        yield* updateTurn(current);
        yield* updateThread({
          ...thread,
          status: broken ? "error" : "idle",
          nativeThreadRef,
          // Unset until omp writes the file, so a lost file can be told from an unwritten one.
          nativeConversationHeadRef:
            branch?.leaf && (thread.nativeConversationHeadRef || hasReply(branch.messages))
              ? nativeRef(branch.leaf)
              : null,
        });
        yield* updateSession(failure || broken ? "error" : "ready", failure?.message ?? null);
        const base = {
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: turnInput.runOrdinal,
          threadDisposition: broken ? ("broken" as const) : ("reusable" as const),
        };
        const children =
          lingering.has(current) && status !== "completed"
            ? { childTurnsContinue: true as const }
            : {};
        active = null;
        last = current;
        if (failure) {
          const itemOrdinal = activity.ordinal(`terminal-failure:${turn.id}`);
          const turnItem = makeProviderFailureTurnItem({
            ...base,
            threadId: turnInput.threadId,
            runId: turnInput.runId,
            nodeId: turnInput.rootNodeId,
            itemOrdinal,
            failure,
            occurredAt: completedAt,
          });
          yield* emit({ type: "turn_item.updated", driver, turnItem });
          yield* emit({
            type: "turn.terminal",
            ...base,
            ...children,
            status: "failed",
            failure,
            failureItemOrdinal: itemOrdinal,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            ...base,
            ...children,
            status: current.interrupted ? "interrupted" : "completed",
            failure: null,
          });
        }
      });

      const abort = (timeoutMs = 5000) =>
        connection.request({ type: "abort_and_restore_queue" }, timeoutMs);
      /**
       * An abort only pauses a loop, which would then repeat the user's next message, and it leaves a
       * goal active that was between two turns.
       */
      const endAutonomy = Effect.gen(function* () {
        const live = yield* state();
        if (field(live, "loop")) yield* silently("/loop off");
        if (goalOf(live)?.status === "active") yield* pauseGoal;
      }).pipe(Effect.ignore);
      const dropWake = Effect.suspend(() => {
        const edge = wake?.frames.findLast(
          (frame) => frame["type"] === "agent_start" || yields(frame),
        );
        wake = null;
        delivering = [];
        return (
          edge?.["type"] === "agent_start"
            ? abort().pipe(Effect.andThen(endAutonomy), Effect.ignore)
            : Effect.void
        ).pipe(Effect.andThen(publishRoster()));
      });
      const startWake = Effect.fn("Omp.startWake")(function* (event: Frame) {
        // No thread could show this run.
        if (!loaded?.appThreadId) return yield* connection.send({ type: "abort" });
        const held = { frames: [event] };
        wake = held;
        const loopNotice = runningLoopNotice(loop);
        announcedLoop = loopNotice !== undefined;
        const summary =
          loopNotice ?? (goal?.status === "active" ? "Continuing with the goal" : undefined);
        const notification =
          backgroundWorkNotification(ended) ??
          (summary && { source: { kind: "background_task" }, outcome: "updated", summary });
        ended = [];
        const clear = () =>
          lock.withPermit(Effect.suspend(() => (wake === held ? dropWake : Effect.void)));
        yield* continuations.offer({
          threadId: loaded.appThreadId,
          providerThreadId: loaded.id,
          driver,
          detail: null,
          ...(notification ? { notification } : {}),
          delivery: "adapter_buffered",
          dispatchIfCurrent: (dispatch) =>
            lock.withPermit(
              Effect.suspend(() => (wake === held ? Effect.asSome(dispatch) : Effect.succeedNone)),
            ),
          clearIfCurrent: clear,
          onRunEndedWithoutStarting: clear,
        });
      });
      const handleIdle = Effect.fnUntraced(function* (event: Frame) {
        if (event["type"] === "agent_start") return yield* startWake(event);
        const dialog = event["type"] === "extension_ui_request";
        if (dialog && event["method"] !== "notify") return yield* dialogs.handle(event);
        if (last)
          yield* last.activity.handle(
            dialog
              ? { type: "notice", level: event["notifyType"], message: event["message"] }
              : event,
          );
      });
      /** Gives a frame to the finished turn whose job, subagent or compaction it is about. */
      const handleOwned = Effect.fnUntraced(function* (event: Frame) {
        let owned = false;
        for (const turn of new Set(last ? [...lingering, last] : lingering)) {
          if (!turn.activity.owns(event)) continue;
          owned = true;
          yield* turn.activity.handle(event);
          if (isSubagentReply(event)) {
            const { turnTokenUsage } = turn.activity.usage();
            turn.turn = { ...turn.turn, ...(turnTokenUsage ? { turnTokenUsage } : {}) };
            yield* updateTurn(turn);
          }
          yield* releaseIfDone(turn);
        }
        if (owned) yield* publishEnded();
        return owned;
      });

      const sendPrompt = Effect.fnUntraced(function* (
        current: ActiveTurn,
        body: Frame,
        notes: AppNotes = [],
      ) {
        const id = `prompt-${++sequence}`;
        // omp can be in a run of its own that T3 has not seen yet, and refuses a plain prompt then.
        yield* connection.send({ type: "prompt", id, streamingBehavior: "steer", ...body });
        current.pending.set(id, { steer: null, read: false, notes });
        return id;
      });
      /** Follows a compaction to its end. False when the frame is not about that. */
      const handleCompaction = Effect.fnUntraced(function* (current: ActiveTurn, event: Frame) {
        const id = current.compaction?.id;
        if (!id) return false;
        const probe = `${id}:end`;
        if (event["type"] === "manual_compaction_end") {
          const error = str(event, "errorMessage");
          if (error && event["aborted"] !== true && event["skipped"] !== true)
            current.failure = promptFailure(error, yield* DateTime.now);
        } else if (event["type"] !== "response" || event["success"] !== true) return false;
        else if (event["id"] === probe) {
          if (field(event["data"], "isCompacting") === true) return true;
          current.pending.delete(id);
          // T3's extension reports the new size too, but often only after the turn has ended.
          const context = field(event["data"], "contextUsage");
          const usedTokens = num(context, "tokens");
          const maxTokens = num(context, "contextWindow");
          if (current.compaction?.started && usedTokens !== undefined)
            yield* current.activity.measureContext(
              { usedTokens, ...(maxTokens === undefined ? {} : { maxTokens }) },
              true,
            );
          return true;
        } else if (event["id"] !== id) return false;
        // Not a request: this answer must keep its place behind the frames omp wrote before it.
        yield* connection.send({ type: "get_state", id: probe });
        return true;
      });

      /** Takes omp's answer to T3's `/plan on`. False when the frame is not about that. */
      const handleEntering = Effect.fnUntraced(function* (current: ActiveTurn, event: Frame) {
        const { entering } = current;
        if (!entering) return false;
        if (event["type"] === "command_output") {
          entering.output = str(event, "text") ?? "";
          return true;
        }
        if (event["type"] !== "response" || event["id"] !== entering.id) return false;
        current.entering = null;
        current.pending.delete(entering.id);
        const live = yield* state();
        const restores = userPlans();
        if (field(live, "planModeEnabled") !== true) {
          const reason = (entering.output || str(event, "error"))?.trim();
          current.planPending = true;
          current.failure = makeProviderFailure({
            message: [
              `omp did not turn plan mode on, so nothing was sent.${reason ? ` omp said: ${reason}` : ""}`,
              ...(restores ? ["Send /plan off to go on without plan mode."] : []),
            ].join(" "),
          });
        } else {
          plansForT3 = !restores;
          planRowDropped = false;
          yield* current.activity.handle({
            type: "notice",
            message: restores
              ? `omp opened this session outside plan mode, so T3 Code turned it on again. ${PLAN_MODE_EXIT}`
              : PLAN_MODE_ON,
          });
          if (!current.interrupted) {
            yield* entering.begin(field(live, "isStreaming") === true);
            return true;
          }
        }
        if (current.pending.size === 0 && !current.running) yield* finish(current);
        return true;
      });

      // One serial consumer keeps every output row ahead of the terminal that closes it.
      const handle = Effect.fnUntraced(function* (frame: Frame) {
        const nested =
          frame["method"] === "setStatus" && frame["statusKey"] === OMP_CALL_STATUS_KEY
            ? Option.getOrUndefined(decodeOmpNestedCall(frame["statusText"]))
            : undefined;
        const event: Frame = nested ? { ...nested, type: "t3_call" } : frame;
        if (frame["method"] === "setStatus" && frame["statusKey"] === OMP_APPROVALS_STATUS_KEY) {
          policies = new Map(
            Option.getOrElse(decodeOmpApprovals(frame["statusText"]), () => []).map(
              ([server, tool, policy]) => [`${server}\0${tool}`, policy],
            ),
          );
          return;
        }
        if (frame["method"] === "setStatus" && frame["statusKey"] === OMP_SHELL_JOBS_STATUS_KEY) {
          shellJobs = Option.getOrElse(decodeOmpShellJobs(frame["statusText"]), () => []).map(
            ([taskId, label]) => ({
              taskId,
              kind: "command",
              command: label,
              description: label,
            }),
          );
          return yield* publishRoster();
        }
        const type = event["type"];
        // The summary can have dropped them.
        if (type === "auto_compaction_end" || type === "manual_compaction_end") readNotes.clear();
        // omp tells when such a stage starts, and mostly when it ends, but not that its time ran out.
        if (type === "notice" && event["source"] === "anthropic-slow-mode")
          limitResetsAt = undefined;
        if (type === "agent_start") settled = false;
        else if (type === "session_settled") {
          settled = true;
          // Nothing wakes omp any more. A wake it already had still waits for its turn.
          if (!wake) {
            delivering = [];
            yield* publishRoster();
          }
        } else if (type === "available_commands_update") {
          const listed = event["commands"];
          readsPlans =
            Array.isArray(listed) && listed.some((c) => str(c, "name") === OMP_PLAN_COMMAND);
          const commands = parseOmpCommands(event);
          skills = new Set(commands.skills.map((s) => s.name));
          if (options.onCommands) yield* options.onCommands(cwd, commands);
        } else if (type === "command_output") {
          const taken = yield* mcpServers.readOutput(str(event, "text") ?? "");
          yield* reportMcpServers();
          if (taken) return;
          if (ignoredOutputs > 0) {
            ignoredOutputs -= 1;
            return;
          }
          yield* mcpServers.readOtherOutput;
        } else if (mcpServers.readStatus(event)) return yield* reportMcpServers();
        else if (
          type === "extension_ui_request" &&
          event["method"] === "setStatus" &&
          event["statusKey"] === OMP_USAGE_STATUS_KEY
        )
          return yield* recordUsage(event);
        else if (event["method"] === "setStatus" && event["statusKey"] === OMP_PLAN_STATUS_KEY) {
          const plan = Option.getOrUndefined(decodeOmpPlan(event["statusText"]));
          return plan && (yield* dialogs.plan(plan));
        } else if (type === "loop_updated") {
          loop = event["loop"];
          return;
        } else if (type === "goal_updated") {
          const previous = goal;
          goal = readOmpGoal(event["goal"]);
          // What it used goes out with the usage report of the same reply.
          if (
            loaded &&
            (active || (last && !wake)) &&
            (goal?.status !== previous?.status ||
              goal?.startedAt !== previous?.startedAt ||
              goal?.tokenBudget !== previous?.tokenBudget)
          )
            yield* updateThread(loaded, !active);
          return;
        }
        // One message can report jobs of several turns, the active one included.
        if (type !== "message_update" && (yield* handleOwned(event)) && type !== "message_end")
          return;
        const current = active;
        if (!current) {
          if (!wake) return yield* handleIdle(event);
          wake.frames.push(event);
          return;
        }
        if (type === "extension_ui_request") return yield* dialogs.handle(event);
        if (yield* handleEntering(current, event)) return;
        if (type === "agent_start" && !current.running) {
          // omp goes on with a goal or a loop before it reports the result of the prompt it finished.
          // While T3 waits for plan mode, omp has not got this turn's prompt yet.
          const waiting = current.entering ? [] : [...current.pending.values()];
          if (waiting.length > 0 && waiting.every(({ read, untilYield }) => read && !untilYield)) {
            yield* finish(current);
            return yield* startWake(event);
          }
          // A run of omp's own already shows it as its first row.
          const message = isContinuation(current.input) ? undefined : runningLoopNotice(loop);
          if (message) yield* current.activity.handle({ type: "notice", message });
        }
        const { compaction } = current;
        if (compaction?.id) {
          if (type === "manual_compaction_start") compaction.started = true;
          // The compaction's own row says it.
          if (type === "command_output" && compaction.started) return;
        }
        yield* current.activity.handle(event);
        // Saved at once, because omp can die before the turn ends.
        if (
          (type === "agent_start" || type === "command_output") &&
          PLAN_COMMAND.test(current.input.message.text)
        )
          yield* state().pipe(
            Effect.flatMap((live) => followPlanMode(current, live)),
            Effect.ignore,
          );
        if (yield* handleCompaction(current, event)) {
          if (current.pending.size > 0) return;
        } else if (recordsUserPrompt(event)) {
          // omp names no prompt here, but it reads them in the order they were sent.
          const prompt = [...current.pending.values()].find(({ read }) => !read);
          if (prompt) prompt.read = true;
          for (const { key, text } of prompt?.notes ?? []) readNotes.set(key, text);
          if (prompt?.steer) yield* setSteer(current, prompt.steer, "completed", true);
        } else if (type === "agent_start") {
          current.running = true;
        } else if (type === "session_settled" || yields(event)) {
          current.running = false;
          if (type !== "session_settled")
            for (const [id, { untilYield }] of current.pending)
              if (untilYield) current.pending.delete(id);
        } else if (type === "retry_fallback_applied") {
          fellBack = true;
        } else if (type === "config_update") {
          // The user picked a model or level with a command, which replaces the retry's.
          fellBack = false;
        } else if (
          type === "prompt_result" ||
          (type === "response" && (event["command"] === "prompt" || event["command"] === "resume"))
        ) {
          const id = str(event, "id");
          const prompt = id ? current.pending.get(id) : undefined;
          if (!id || !prompt) return;
          if (
            type === "response" &&
            event["success"] === true &&
            field(event["data"], "agentInvoked") !== false &&
            // A Stop that came first cancelled the run this would start.
            !(prompt.untilYield && current.interrupted && !current.running)
          )
            return;
          const { steer, read } = prompt;
          current.pending.delete(id);
          const failed = event["status"] === "error" || event["success"] === false;
          const aborted = event["status"] === "aborted";
          if (steer && !read)
            yield* setSteer(current, steer, aborted || failed ? "cancelled" : "completed");
          if (failed && !steer)
            current.failure = promptFailure(
              event["error"] === "Nothing to resume"
                ? "There is nothing to continue: this omp session has no conversation yet."
                : event["error"],
              yield* DateTime.now,
            );
          if (aborted && !steer) current.interrupted = true;
        } else if (type === "rpc_frame_error") {
          return yield* new OmpRpcError({
            operation: "read",
            detail: "omp output exceeded its transport limit",
          });
        } else return;
        if (current.pending.size > 0 || current.running) return;
        if (compaction?.id === null && !current.interrupted)
          compaction.id = yield* sendPrompt(current, compaction.body);
        else yield* finish(current);
      });
      const disconnect = Effect.fn("Omp.disconnect")(function* (cause: unknown) {
        const current = active;
        wake = null;
        // The next process finds it paused.
        if (goal?.status === "active") goal = { ...goal, status: "paused" };
        if (current) {
          current.failure = makeProviderFailure({
            message:
              `omp disconnected before the turn finished. ${str(cause, "detail") ?? ""}`.trim(),
            cause,
          });
          yield* finish(current, true);
        }
        // The roster stays: the server reads it to tell the agent what it lost, then clears it.
        yield* endBackground("interrupted");
        if (last) yield* last.activity.stopBackground("interrupted");
        yield* Queue.fail(
          events,
          new Adapter.ProviderAdapterEventStreamError({ driver, providerSessionId, cause }),
        );
        yield* connection.terminate;
      });
      yield* Queue.take(connection.events).pipe(
        Effect.flatMap((event) => lock.withPermit(handle(event))),
        Effect.forever,
        Effect.catch((cause) => lock.withPermit(disconnect(cause))),
        Effect.forkScoped,
      );
      yield* connection.request({ type: "set_ask_dialog", enabled: true }).pipe(Effect.ignore);
      yield* connection.request({ type: "set_subagent_subscription", level: "events" });
      const baseline = yield* state();
      liveFile = str(baseline, "sessionFile");
      sessionName = str(baseline, "sessionName");
      const register = Effect.fn("Omp.register")(function* (
        id: ThreadId,
        existing?: Thread,
        {
          forceNew = false,
          mustExist = input.requireExistingSession === true,
          picked = input.modelSelection,
        } = {},
      ) {
        if (active) return yield* protocolError("Cannot change an active omp session");
        const requested =
          existing?.nativeThreadRef?.nativeId ?? (loaded ? undefined : input.initialNativeThreadId);
        if (forceNew || (!requested && loaded && loaded.appThreadId !== id)) {
          yield* transition({ type: "new_session" });
        } else if (requested && requested !== liveFile) {
          // omp opens a missing file as a new, empty session without saying so. It refuses an id.
          if (
            path.isAbsolute(requested) &&
            (mustExist || existing?.nativeConversationHeadRef) &&
            !(yield* fs.exists(requested).pipe(Effect.orElseSucceed(() => false)))
          )
            return yield* protocolError(`The omp session file is gone: ${requested}`);
          yield* switchTo(requested, picked);
        }
        if (!liveFile) return yield* protocolError("omp returned no session file");
        const thread = existing ?? (yield* freshThread(id, liveFile));
        const branch =
          requested && !thread.nativeConversationHeadRef && !forceNew
            ? yield* readBranch(connection)
            : undefined;
        const head = branch && hasReply(branch.messages) ? branch.leaf : null;
        loaded = {
          ...thread,
          providerSessionId,
          appThreadId: id,
          status: "idle",
          goal,
          pendingBackgroundTasks: roster(),
          nativeThreadRef: nativeRef(liveFile),
          ...(head ? { nativeConversationHeadRef: nativeRef(head) } : {}),
          ...(forceNew ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
        };
        return loaded;
      });
      /** Copies a session with a process of its own, since the source's process may hold it. */
      const copySession = Effect.fn("Omp.copySession")(function* (file: string) {
        const copier = yield* makeOmpConnection({
          command: config.binaryPath || "omp",
          args: yield* ompForkArgs(config, file),
          env: integration.env,
          cwd,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        const copy = str(yield* copier.request({ type: "get_state" }), "sessionFile");
        if (!copy || copy === file) return yield* protocolError("omp did not create a fork");
        return copy;
      }, Effect.scoped);
      const discardCopy = Effect.fn("Omp.discardCopy")(
        function* (copy: string) {
          if (liveFile === copy) yield* transition({ type: "new_session" }).pipe(Effect.ignore);
          yield* fs.remove(copy, { force: true });
          // omp keeps a session's artifacts in the folder beside its file.
          yield* fs.remove(copy.replace(/\.jsonl$/u, ""), { recursive: true, force: true });
        },
        Effect.ignore({ log: true }),
      );
      const payload = Effect.fn("Omp.payload")(function* (
        { text, attachments }: Adapter.ProviderAdapterTurnMessage,
        appContext: AppNotes = [],
      ) {
        if (text.includes("$")) {
          if (!skills)
            skills = new Set(
              parseOmpCommands(
                yield* connection.request({ type: "get_available_commands" }),
              ).skills.map((s) => s.name),
            );
          text = text.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) =>
            skills?.has(name) ? `${prefix}/skill:${name}` : match,
          );
        }
        // omp runs a command only at the start of a prompt, so its notes wait for the next one.
        const notes = /^\s*\//u.test(text)
          ? []
          : appContext.filter((note) => readNotes.get(note.key) !== note.text);
        // An app wrote these, not the user. A tag of its own must not end the quote.
        const quoted = notes.map(({ key, text: note, updatedAt }) => {
          const safe = note.replace(/<(?=\s*\/?\s*external_)/giu, "&lt;");
          const updated = updatedAt === undefined ? "" : ` updated_at="${updatedAt}"`;
          return `<external_${key}${updated}>${safe}</external_${key}>\n\n`;
        });
        text = quoted.join("") + text;
        const message = yield* providerMessageTextWithAttachmentPaths({
          text,
          attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        const images = [];
        for (const attachment of attachments) {
          if (!isProviderNativeImageAttachment(attachment)) continue;
          const file = host.resolveAttachmentPath(attachment);
          if (!file) return yield* protocolError("Could not resolve the attached image");
          const bytes = yield* fs.readFile(file);
          images.push({
            type: "image",
            data: Buffer.from(bytes).toString("base64"),
            mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
          });
        }
        return { body: images.length ? { message, images } : { message }, notes };
      });
      const startTurn = Effect.fn("Omp.startTurn")(
        function* (turnInput: Adapter.ProviderAdapterTurnInput) {
          if (active)
            return yield* new Adapter.ProviderAdapterProtocolError({
              driver,
              reason: "previous_turn_active",
              detail: "The previous omp turn is still running",
            });
          const thread = turnInput.providerThread;
          if (!loaded || thread.nativeThreadRef?.nativeId !== liveFile)
            return yield* protocolError("The requested omp session is not loaded");
          // The server keeps the id it reserved for a fork.
          loaded = { ...loaded, id: thread.id };
          if (turnInput.runtimePolicy.runtimeMode !== runtimePolicy.runtimeMode)
            return yield* protocolError("Changing omp permissions requires a new session");
          const continuation = isContinuation(turnInput);
          const resume = turnInput.resume === true;
          const prompt =
            continuation || resume
              ? undefined
              : yield* payload(turnInput.message, turnInput.appContext);
          const goalCommand = prompt ? parseGoalCommand(turnInput.message) : null;
          let body = prompt?.body;
          // A fork or a missed history read can leave a nonempty session without a saved head.
          const head =
            loaded.nativeConversationHeadRef?.nativeId ?? (yield* readBranch(connection)).leaf;
          let busy = false;
          let enters = false;
          let planPending = false;
          if (!continuation) {
            yield* applySelection(turnInput.modelSelection).pipe(
              // T3 shows a setup error's own text, and only a general one for any other cause.
              Effect.catchIf(
                isModelUnusable,
                (cause) =>
                  new ProviderSetupError({
                    instanceId,
                    operation: "set_model",
                    detail: `omp cannot use the model ${turnInput.modelSelection.model}: it is gone or has no key. Choose another model.`,
                    cause,
                  }),
              ),
            );
            yield* applyTitle(turnInput.appThread.title);
            busy = field(applied, "isStreaming") === true;
            const plans = turnInput.runtimePolicy.interactionMode === "plan";
            let planning = field(applied, "planModeEnabled") === true;
            // Only a plan mode of T3's own ends with the thread's: the user leaves his himself.
            if (planning && !plans && plansForT3) {
              yield* silently("/plan off");
              if (field(yield* state(), "planModeEnabled") === true)
                return yield* protocolError("omp did not leave plan mode");
              plansForT3 = false;
              planning = false;
            }
            if (!planning && (plans || userPlans())) {
              // omp refuses plan mode while it has a goal, and these must still reach that goal.
              const startsNothing =
                goalCommand !== null && goalCommand.type !== "set" && goalCommand.type !== "resume";
              enters = !startsNothing && !PLAN_OFF_COMMAND.test(turnInput.message.text);
              planPending = startsNothing;
            }
            if (goalCommand) {
              // omp forgets a finished goal, which T3 shows until the next command.
              goal = goalOf(applied);
              const { first, message } = ompGoalPrompt(goalCommand, goal);
              // omp takes no goal in plan mode, so the paused one must not make room for it.
              if (first && !planning && !enters)
                yield* connection.request({ type: "goal", op: first });
              body = { message };
            }
            const running = activeModel(applied);
            yield* integration.writeRuntime({
              agentFeedback: turnInput.agentFeedback ?? "off",
              model: running && `${running.provider}/${running.modelId}`,
              modelName: str(field(applied, "model"), "name"),
              runtimePolicy: turnInput.runtimePolicy,
            });
            const next = turnInput.runtimePolicy.workspace?.extraRoots ?? [];
            // omp refuses this during a run of its own; the next turn tries again.
            if (!busy && next.join("\n") !== folders.join("\n")) {
              yield* setFolders(next, folders);
              // omp holds the change back while its prompt cache is warm, unless told to reload.
              yield* silently("/reload");
            }
          }
          const startedAt = yield* DateTime.now;
          const synthetic = `${thread.id}:attempt:${turnInput.attemptId}`;
          const turn: OrchestrationV2ProviderTurn = {
            id: ids.derive.providerTurn({ driver, nativeTurnId: synthetic }),
            providerThreadId: thread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: { driver, nativeId: synthetic, strength: "weak" },
            ...(thread.nativeThreadRef ? { nativeThreadRef: thread.nativeThreadRef } : {}),
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          };
          if (turnInput.onPromptOffer) yield* turnInput.onPromptOffer;
          const turnScope = yield* Scope.fork(scope);
          const agentDevenv = readAgentDevenv(connection.pid);
          const activity = yield* makeOmpActivity({
            input: turnInput,
            providerTurn: turn,
            agentDevenv,
            mcpSessions: sessions,
            shownPages,
            proposal,
            panelScope: scope,
            captureApp: (call) =>
              mcpApps && mcpSession
                ? captureOmpMcpApp({
                    ...call,
                    apps: mcpApps,
                    host,
                    session: mcpSession,
                    threadId: turnInput.threadId,
                  })
                : Effect.undefined,
            emit,
          }).pipe(
            Effect.provideService(Scope.Scope, turnScope),
            Effect.provideService(IdAllocator.IdAllocatorV2, ids),
          );
          const held = wake;
          delivering = [];
          const current: ActiveTurn = {
            input: turnInput,
            turn,
            activity,
            scope: turnScope,
            pending: new Map(),
            compaction:
              body && COMPACT_COMMAND.test(turnInput.message.text)
                ? { body, id: null, started: false }
                : null,
            entering: null,
            head,
            adopted: held !== null || resume,
            running: false,
            planPending,
            stopping: false,
            interrupted: false,
          };
          const begin = Effect.fnUntraced(function* (busy: boolean) {
            if (current.compaction) {
              if (!busy)
                current.compaction.id = yield* sendPrompt(current, current.compaction.body);
            } else if (body) yield* sendPrompt(current, body, prompt?.notes);
            else if (resume && !busy) {
              const id = `resume-${++sequence}`;
              yield* connection.send({ type: "resume", id });
              current.pending.set(id, { steer: null, read: true, untilYield: true });
            }
          });
          if (enters) {
            const id = `plan-${++sequence}`;
            yield* connection.send({
              type: "prompt",
              id,
              streamingBehavior: "steer",
              message: "/plan on",
            });
            current.pending.set(id, { steer: null, read: true });
            current.entering = { id, begin };
          } else yield* begin(busy);
          if (!continuation) {
            session = { ...session, model: turnInput.modelSelection.model };
            ended = [];
          }
          active = current;
          wake = null;
          yield* reportMcpServers();
          yield* updateTurn(current);
          yield* updateThread({
            ...thread,
            status: "active",
            firstRunOrdinal: thread.firstRunOrdinal ?? turnInput.runOrdinal,
            lastRunOrdinal: turnInput.runOrdinal,
            ...(agentDevenv === undefined
              ? {}
              : { nativeMetadata: { ...thread.nativeMetadata, agentDevenv } }),
          });
          yield* updateSession("running");
          if (
            limitResetsAt !== undefined &&
            limitResetsAt * 1000 <= DateTime.toEpochMillis(startedAt) &&
            !continuation &&
            field(applied, "usageLimit") === undefined
          ) {
            limitResetsAt = undefined;
            yield* activity.handle({
              type: "notice",
              message: "The usage limit has reset. Replies run at normal speed again.",
            });
          }
          yield* Effect.gen(function* () {
            for (const frame of held?.frames ?? []) yield* handle(frame);
            if (!continuation || held) return;
            // Another turn already showed that run, and may have ended the loop.
            if (announcedLoop && !loop)
              yield* activity.handle({ type: "notice", message: "The loop has ended." });
            yield* finish(current);
          }).pipe(Effect.catch(disconnect));
        },
        (effect, turnInput) =>
          effect.pipe(
            Effect.tapError(() => (isContinuation(turnInput) ? dropWake : Effect.void)),
            lock.withPermit,
            Effect.mapError((cause) =>
              cause._tag === "ProviderAdapterTurnStartError"
                ? cause
                : new Adapter.ProviderAdapterTurnStartError({
                    driver,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                    refusedBeforePrompt: true,
                  }),
            ),
          ),
      );

      const runtime: Adapter.ProviderAdapterSessionRuntime = {
        driver,
        instanceId,
        providerSessionId,
        get providerSession() {
          return session;
        },
        events: Stream.fromQueue(events),
        canResumeAfterRestart: true,
        retireProcess: connection.terminate,
        backgroundTasksEndWithProcess: true,
        hasPendingBackgroundWork: Effect.sync(
          () => !settled || wake !== null || lingering.size > 0 || shellJobs.length > 0,
        ),
        ensureThread: ({ threadId: id, existingProviderThread, forceNewNativeThread }) =>
          register(id, existingProviderThread, { forceNew: forceNewNativeThread }).pipe(
            lock.withPermit,
            Effect.mapError((cause) =>
              cause._tag === "OmpRpcError" ? asProtocolError(cause) : cause,
            ),
          ),
        resumeThread: ({ providerThread, threadId: id, importedNativeSession, modelSelection }) =>
          register(id ?? providerThread.appThreadId ?? threadId, providerThread, {
            mustExist: importedNativeSession || input.requireExistingSession,
            picked: modelSelection,
          }).pipe(
            lock.withPermit,
            Effect.mapError((cause) =>
              cause._tag === "ProviderAdapterThreadInUseError"
                ? cause
                : new Adapter.ProviderAdapterResumeThreadError({
                    driver,
                    providerSessionId,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
            ),
          ),
        startTurn,
        resumeTurn: (turnInput) => startTurn(Adapter.resumeTurnInput(turnInput)),
        // The `compact` command would hold up every later one, Stop included, until it is done.
        compactThread: (turnInput) =>
          startTurn({ ...turnInput, message: { ...turnInput.message, text: "/compact" } }),
        applyModelSelection: Effect.fn("Omp.applyModelSelection")(
          function* ({ providerThread, modelSelection }) {
            if (loaded?.id !== providerThread.id) return;
            yield* applySelection(modelSelection);
            session = { ...session, model: modelSelection.model };
          },
          lock.withPermit,
          Effect.mapError(asProtocolError),
        ),
        applyThreadTitle: ({ providerThread, title }) =>
          lock.withPermit(
            Effect.suspend(() =>
              loaded?.id === providerThread.id ? applyTitle(title) : Effect.void,
            ),
          ),
        ...(mcpApps ? { mcpApps } : {}),
        mcpSignIn: mcpServers.mcpSignIn,
        reportsSteerAcceptance: true,
        steerTurn: Effect.fn("Omp.steerTurn")(
          function* (steer) {
            const current = active;
            if (
              !current ||
              current.turn.id !== steer.providerTurnId ||
              current.interrupted ||
              current.compaction ||
              COMPACT_COMMAND.test(steer.message.text)
            )
              return yield* new Adapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: steer.providerThread.id,
                providerTurnId: steer.providerTurnId,
              });
            if (steer.modelSelection) yield* applySelection(steer.modelSelection);
            const { body, notes } = yield* payload(steer.message, steer.appContext);
            const id = `steer-${++sequence}`;
            yield* connection.send({
              type: "prompt",
              id,
              streamingBehavior: "steer",
              ...body,
            });
            current.pending.set(id, { steer: steer.message.messageId, read: false, notes });
            yield* setSteer(current, steer.message.messageId, "pending");
          },
          (effect, steer) =>
            effect.pipe(
              lock.withPermit,
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerDeclinedError"
                  ? cause
                  : new Adapter.ProviderAdapterSteerRunError({
                      driver,
                      providerThreadId: steer.providerThread.id,
                      providerTurnId: steer.providerTurnId,
                      cause,
                    }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("Omp.interruptTurn")(function* (stop) {
          const current = active;
          // With no turn running, Stop is for the work the last ones left behind.
          if (
            current
              ? current.turn.id !== stop.providerTurnId || current.stopping
              : settled && !wake && !lingering.size && !shellJobs.length
          )
            return;
          if (current) {
            current.interrupted = true;
            current.stopping = true;
            yield* dialogs.cancel;
          }
          for (const { activity } of current ? [...lingering, current] : lingering)
            for (const subagentId of activity.runningSubagents.values())
              yield* connection
                .request({ type: "cancel_subagent", subagentId }, 2000)
                .pipe(Effect.ignore);
          yield* abort().pipe(
            Effect.andThen(connection.request({ type: "prompt", message: KILL_JOBS }, 5000)),
            Effect.tapError(() => connection.terminate),
            Effect.mapError(asProtocolError),
          );
          ignoredOutputs += 1;
          yield* endAutonomy;
          wake = null;
          yield* endBackground("cancelled");
          yield* publishRoster();
          ended = [];
          if (current)
            yield* Effect.suspend(() =>
              active === current ? connection.terminate : Effect.void,
            ).pipe(Effect.delay("5 seconds"), Effect.forkIn(current.scope));
        }, lock.withPermit),
        awaitBackgroundTasks: Effect.fn("Omp.awaitBackgroundTasks")(function* ({
          taskIds,
          awaited,
          needsUserAction,
        }) {
          const known = new Set(listed().map(({ taskId }) => taskId));
          const matched = [...new Set(taskIds)].filter((taskId) => known.has(taskId));
          for (const taskId of matched)
            marks.set(taskId, { awaited, needsUserAction: awaited && needsUserAction === true });
          yield* publishRoster();
          return { matched };
        }, lock.withPermit),
        stopTask: Effect.fn("Omp.stopTask")(function* ({ taskId }) {
          // The command also takes `all`, so pass on only the id of a job that runs.
          if (!listed().some((task) => task.kind === "command" && task.taskId === taskId)) return;
          // Only a job of the other kind says once more that it ended.
          if (!shellJobs.some((task) => task.taskId === taskId)) stoppedJobs.add(taskId);
          yield* silently(`/jobs kill ${taskId}`);
        }, Effect.mapError(asProtocolError)),
        steerSubagent: ({ nativeTaskId, text }) =>
          connection
            .request({ type: "steer_subagent", subagentId: nativeTaskId, message: text })
            .pipe(
              Effect.mapError(
                ({ detail }) =>
                  new Adapter.ProviderAdapterSubagentMessageError({ driver, reason: detail }),
              ),
              Effect.asVoid,
            ),
        stopSubagent: Effect.fn("Omp.stopSubagent")(function* ({ nativeTaskId }) {
          const result = yield* connection.request({
            type: "cancel_subagent",
            subagentId: nativeTaskId,
          });
          // omp knows a subagent that still waits for its turn only as a job.
          if (field(result, "cancelled") === false) yield* silently(`/jobs kill ${nativeTaskId}`);
        }, Effect.mapError(asProtocolError)),
        respondToRuntimeRequest: (response) => lock.withPermit(dialogs.respond(response)),
        readThreadSnapshot: ({ providerThread }) =>
          lock
            .withPermit(
              Effect.gen(function* () {
                const thread = yield* register(
                  providerThread.appThreadId ?? threadId,
                  providerThread,
                );
                return yield* readSnapshot(connection, thread, thread.appThreadId ?? threadId);
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new Adapter.ProviderAdapterReadThreadSnapshotError({
                    driver,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
              ),
            ),
        rollbackThread: Effect.fn("Omp.rollbackThread")(
          function* ({ providerThread, target, providerThreadTurns }) {
            const thread = yield* register(providerThread.appThreadId ?? threadId, providerThread);
            const entryId = yield* firstDiscarded(
              connection,
              thread,
              providerThreadTurns,
              target.type === "thread_start" ? 0 : target.providerTurn.ordinal,
            );
            if (entryId) yield* rewindBefore(entryId);
            const snapshot = yield* readSnapshot(
              connection,
              { ...thread, contextUsage: null, updatedAt: yield* DateTime.now },
              thread.appThreadId ?? threadId,
            );
            loaded = snapshot.providerThread;
            planRowDropped = true;
            return snapshot;
          },
          (effect, rollback) =>
            effect.pipe(
              lock.withPermit,
              Effect.mapError(
                (cause) =>
                  new Adapter.ProviderAdapterRollbackThreadError({
                    driver,
                    providerThreadId: rollback.providerThread.id,
                    checkpointId: rollback.target.checkpointId,
                    cause,
                  }),
              ),
            ),
        ),
        forkThread: Effect.fn("Omp.forkThread")(
          function* (fork) {
            if (active) return yield* protocolError("Cannot change an active omp session");
            const source = fork.sourceProviderThread;
            const file = source.nativeThreadRef?.nativeId;
            if (!file) return yield* protocolError("The thread to fork has no omp session");
            const turns = fork.sourceProviderTurns ?? [];
            const target = turns.find((t) => t.id === fork.providerTurnId);
            if (fork.providerTurnId && !target)
              return yield* protocolError("Unknown omp fork point");
            const copy = yield* copySession(file);
            yield* Effect.gen(function* () {
              yield* switchTo(copy, fork.modelSelection ?? input.modelSelection);
              const boundary =
                target && (yield* firstDiscarded(connection, source, turns, target.ordinal));
              const head = source.nativeConversationHeadRef?.nativeId;
              if (boundary) yield* rewindBefore(boundary);
              else if (head) {
                // The source may be in a turn, which the copy then holds a part of.
                const [unfinished] = (yield* readBranch(connection, head)).messages;
                if (unfinished) yield* navigate(head, unfinished.id);
              }
            }).pipe(Effect.onError(() => discardCopy(copy)));
            loaded = {
              ...(yield* freshThread(fork.targetThreadId, copy)),
              goal,
              ...(source.nativeMetadata?.ompPlanMode
                ? { nativeMetadata: { ompPlanMode: source.nativeMetadata.ompPlanMode } }
                : {}),
              ownerNodeId: fork.ownerNodeId ?? null,
              forkedFrom: {
                providerThreadId: source.id,
                ...(fork.providerTurnId ? { providerTurnId: fork.providerTurnId } : {}),
              },
            };
            return loaded;
          },
          (effect, fork) =>
            effect.pipe(
              lock.withPermit,
              Effect.mapError(
                (cause) =>
                  new Adapter.ProviderAdapterForkThreadError({
                    driver,
                    providerThreadId: fork.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),
      };
      return runtime;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new Adapter.ProviderAdapterOpenSessionError({
              driver,
              providerSessionId: input.providerSessionId,
              // T3 shows a setup error's own text, and only a general one for any other cause.
              cause:
                cause._tag === "OmpRpcError"
                  ? new ProviderSetupError({
                      instanceId,
                      operation: cause.operation,
                      detail: `oh-my-pi could not start. ${cause.detail}`,
                      cause,
                    })
                  : cause,
            }),
        ),
      ),
  );
  return Adapter.ProviderAdapter.of({
    driver,
    instanceId,
    getCapabilities: Effect.fn("Omp.getCapabilities")(() => Effect.succeed(capabilities)),
    needsOwnTurn: Effect.fn("Omp.needsOwnTurn")(({ text }) =>
      Effect.succeed(COMPACT_COMMAND.test(text)),
    ),
    planSelectionTransition: Effect.fn("Omp.planSelectionTransition")(() =>
      Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession,
  });
});

export const OmpAdapterDriver = { create } satisfies ProviderAdapterDriver<
  OmpSettings,
  OmpAdapterDriverEnv
>;
