import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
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
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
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
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { OmpSettings } from "../settings.ts";
import { makeOmpActivity, type OmpActivity } from "./activity.ts";
import { OMP_PROVIDER as driver, OmpProviderCapabilities as capabilities } from "./capabilities.ts";
import { makeOmpDialogs } from "./dialogs.ts";
import { firstDiscarded, nativeRef, readBranch, readSnapshot } from "./history.ts";
import { prepareOmpIntegration } from "./integration.ts";
import { applyOmpModel, ompLaunchArgs } from "./launch.ts";
import { field, makeOmpConnection, num, str, OmpRpcError } from "./rpc.ts";
import { parseOmpCommands } from "./status.ts";

export type OmpAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | McpProviderSessions.McpProviderSessions;

type Thread = OrchestrationV2ProviderThread;
interface ActiveTurn {
  input: Adapter.ProviderAdapterTurnInput;
  turn: OrchestrationV2ProviderTurn;
  activity: OmpActivity;
  scope: Scope.Closeable;
  pending: Map<string, MessageId | null>;
  head: string | null;
  waitingForSettlement: boolean;
  interrupted: boolean;
  failure?: OrchestrationV2ProviderFailure;
}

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
  options: ProviderAdapterDriverCreateInput<OmpSettings>,
) {
  const { instanceId, config } = options;
  const host = yield* ProviderHost.ProviderHost;
  const sessions = yield* McpProviderSessions.McpProviderSessions;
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
      if (runtimePolicy.interactionMode === "plan")
        return yield* protocolError("omp does not support T3 Plan mode");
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
      let loaded: Thread | undefined;
      let skills: Set<string> | undefined;
      let sequence = 0;
      const dialogs = yield* makeOmpDialogs({
        connection,
        providerSessionId,
        emit,
        turn: () => active?.input ?? null,
        ordinal: (id) => active!.activity.ordinal(id),
      }).pipe(Effect.provideService(IdAllocator.IdAllocatorV2, ids));
      yield* Effect.addFinalizer(() => dialogs.cancel);
      const updateSession = Effect.fn("Omp.updateSession")(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_session.updated", driver, providerSession: session });
      });
      const updateThread = Effect.fn("Omp.updateThread")(function* (thread: Thread) {
        loaded = { ...thread, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_thread.updated", driver, providerThread: loaded });
      });
      let liveFile: string | undefined;
      const state = () => connection.request({ type: "get_state" });
      const transition = Effect.fn("Omp.transition")(function* (record: Record<string, unknown>) {
        const result = yield* connection.request(record);
        if (field(result, "cancelled") !== false || field(result, "aborted") === true)
          return yield* protocolError("omp cancelled the session change");
        return yield* state();
      });
      const switchTo = Effect.fn("Omp.switchTo")(function* (file: string) {
        const result = yield* transition({ type: "switch_session", sessionPath: file });
        if (str(result, "sessionFile") !== file)
          return yield* protocolError("omp opened a different session");
        return result;
      });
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
      ) =>
        emit({
          type: "steer.updated",
          driver,
          threadId: current.input.threadId,
          runId: current.input.runId,
          messageId,
          status,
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
        for (const id of current.pending.values())
          if (id) yield* setSteer(current, id, "cancelled");
        yield* activity.finish(status === "interrupted" ? "cancelled" : status);
        // session_settled is stronger than agent_end: no job or subagent can wake this turn now.
        if (activity.pendingBackgroundTasks().length) yield* activity.finish("cancelled");
        yield* Scope.close(current.scope, Exit.void);
        const thread = loaded ?? turnInput.providerThread;
        const live = broken
          ? undefined
          : yield* state().pipe(Effect.orElseSucceed(() => undefined));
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
        const first = sameFile
          ? branch?.messages.find((message) => message.role === "user")
          : undefined;
        const usage = activity.usage();
        const maxTokens =
          num(field(live, "contextUsage"), "contextWindow") ??
          num(field(live, "model"), "contextWindow");
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: turnInput.threadId,
          providerTurn: {
            ...turn,
            ...usage,
            ...(usage.tokenUsage && maxTokens
              ? { tokenUsage: { ...usage.tokenUsage, maxTokens } }
              : {}),
            ...(nativeThreadRef ? { nativeThreadRef } : {}),
            nativeTurnRef: first
              ? nativeRef(first.id)
              : branch && !branch.messages.length
                ? null
                : turn.nativeTurnRef,
            status,
            completedAt,
          },
        });
        yield* updateThread({
          ...thread,
          status: broken ? "error" : "idle",
          nativeThreadRef,
          nativeConversationHeadRef: branch?.leaf ? nativeRef(branch.leaf) : null,
          pendingBackgroundTasks: [],
        });
        yield* updateSession(failure || broken ? "error" : "ready", failure?.message ?? null);
        const base = {
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: turnInput.runOrdinal,
          threadDisposition: broken ? ("broken" as const) : ("reusable" as const),
        };
        active = null;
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
            status: "failed",
            failure,
            failureItemOrdinal: itemOrdinal,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            ...base,
            status: current.interrupted ? "interrupted" : "completed",
            failure: null,
          });
        }
      });

      // One serial consumer keeps every output row ahead of the terminal that closes it.
      const handle = Effect.fnUntraced(function* (event: Record<string, unknown>) {
        const type = event["type"];
        if (type === "extension_ui_request") return yield* dialogs.handle(event);
        if (type === "available_commands_update")
          skills = new Set(parseOmpCommands(event).skills.map((s) => s.name));
        const current = active;
        if (!current) {
          if (type === "agent_start")
            return yield* new OmpRpcError({
              operation: "prompt",
              detail: "omp started work without a T3 turn",
            });
          return;
        }
        yield* current.activity.handle(event);
        if (type === "prompt_result" || (type === "response" && event["command"] === "prompt")) {
          const id = str(event, "id");
          if (!id || !current.pending.has(id)) return;
          if (
            type === "response" &&
            event["success"] === true &&
            field(event["data"], "agentInvoked") !== false
          )
            return;
          const steer = current.pending.get(id);
          current.pending.delete(id);
          const failed = event["status"] === "error" || event["success"] === false;
          const aborted = event["status"] === "aborted";
          if (steer) yield* setSteer(current, steer, aborted || failed ? "cancelled" : "completed");
          if (failed && !steer)
            current.failure = promptFailure(event["error"], yield* DateTime.now);
          if (aborted && !steer) current.interrupted = true;
          if (type === "prompt_result")
            current.waitingForSettlement = event["sessionSettled"] !== true;
          if (current.pending.size === 0 && !current.waitingForSettlement) yield* finish(current);
        } else if (type === "session_settled") {
          current.waitingForSettlement = false;
          if (current.pending.size === 0) yield* finish(current);
        } else if (type === "rpc_frame_error") {
          return yield* new OmpRpcError({
            operation: "read",
            detail: "omp output exceeded its transport limit",
          });
        }
      });
      const disconnect = Effect.fn("Omp.disconnect")(function* (cause: unknown) {
        const current = active;
        if (current) {
          current.failure = makeProviderFailure({
            message: "omp disconnected before the turn finished.",
            cause,
          });
          yield* finish(current, true);
        }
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
      const register = Effect.fn("Omp.register")(function* (
        id: ThreadId,
        existing?: Thread,
        forceNew = false,
      ) {
        if (active) return yield* protocolError("Cannot change an active omp session");
        const requested =
          existing?.nativeThreadRef?.nativeId ?? (loaded ? undefined : input.initialNativeThreadId);
        if (forceNew || (!requested && loaded && loaded.appThreadId !== id)) {
          liveFile = str(yield* transition({ type: "new_session" }), "sessionFile");
        } else if (requested && requested !== liveFile) {
          liveFile = str(yield* switchTo(requested), "sessionFile");
        }
        if (!liveFile) return yield* protocolError("omp returned no session file");
        const thread = existing ?? (yield* freshThread(id, liveFile));
        const head =
          requested && !thread.nativeConversationHeadRef && !forceNew
            ? (yield* readBranch(connection)).leaf
            : null;
        loaded = {
          ...thread,
          providerSessionId,
          appThreadId: id,
          status: "idle",
          nativeThreadRef: nativeRef(liveFile),
          ...(head ? { nativeConversationHeadRef: nativeRef(head) } : {}),
          ...(forceNew ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
        };
        return loaded;
      });
      const payload = Effect.fn("Omp.payload")(function* ({
        text,
        attachments,
      }: Adapter.ProviderAdapterTurnMessage) {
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
        return images.length ? { message, images } : { message };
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
          if (loaded?.id !== thread.id || thread.nativeThreadRef?.nativeId !== liveFile)
            return yield* protocolError("The requested omp session is not loaded");
          if (turnInput.runtimePolicy.runtimeMode !== runtimePolicy.runtimeMode)
            return yield* protocolError("Changing omp permissions requires a new session");
          const body = yield* payload(turnInput.message);
          // A fork or a missed history read can leave a nonempty session without a saved head.
          const head =
            loaded.nativeConversationHeadRef?.nativeId ?? (yield* readBranch(connection)).leaf;
          yield* applyOmpModel(connection, turnInput.modelSelection, baseline);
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
          const activity = yield* makeOmpActivity({
            input: turnInput,
            providerTurn: turn,
            emit,
          }).pipe(
            Effect.provideService(Scope.Scope, turnScope),
            Effect.provideService(IdAllocator.IdAllocatorV2, ids),
          );
          const id = `prompt-${++sequence}`;
          yield* connection.send({ type: "prompt", id, ...body });
          active = {
            input: turnInput,
            turn,
            activity,
            scope: turnScope,
            pending: new Map([[id, null]]),
            head,
            waitingForSettlement: false,
            interrupted: false,
          };
          const agentDevenv = readAgentDevenv(connection.pid);
          session = { ...session, model: turnInput.modelSelection.model };
          yield* emit({
            type: "provider_turn.updated",
            threadId: turnInput.threadId,
            driver,
            providerTurn: turn,
          });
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
        },
        (effect, turnInput) =>
          effect.pipe(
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
        hasPendingBackgroundWork: Effect.sync(() => active !== null && active.pending.size === 0),
        ensureThread: ({ threadId: id, existingProviderThread, forceNewNativeThread }) =>
          register(id, existingProviderThread, forceNewNativeThread).pipe(
            lock.withPermit,
            Effect.mapError((cause) =>
              cause._tag === "OmpRpcError" ? asProtocolError(cause) : cause,
            ),
          ),
        resumeThread: ({ providerThread, threadId: id }) =>
          register(id ?? providerThread.appThreadId ?? threadId, providerThread).pipe(
            lock.withPermit,
            Effect.mapError(
              (cause) =>
                new Adapter.ProviderAdapterResumeThreadError({
                  driver,
                  providerSessionId,
                  providerThreadId: providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn,
        reportsSteerAcceptance: true,
        steerTurn: Effect.fn("Omp.steerTurn")(
          function* (steer) {
            const current = active;
            if (!current || current.turn.id !== steer.providerTurnId || current.interrupted)
              return yield* new Adapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: steer.providerThread.id,
                providerTurnId: steer.providerTurnId,
              });
            const id = `steer-${++sequence}`;
            yield* connection.send({
              type: "prompt",
              id,
              streamingBehavior: "steer",
              ...(yield* payload(steer.message)),
            });
            current.pending.set(id, steer.message.messageId);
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
          if (!current || current.turn.id !== stop.providerTurnId || current.interrupted) return;
          current.interrupted = true;
          yield* dialogs.cancel;
          for (const subagentId of current.activity.runningSubagents.values())
            yield* connection
              .request({ type: "cancel_subagent", subagentId }, 2000)
              .pipe(Effect.ignore);
          yield* connection.request({ type: "abort_and_restore_queue" }, 5000).pipe(
            Effect.tapError(() => connection.terminate),
            Effect.mapError(asProtocolError),
          );
          // An acknowledged abort may still leave a background job holding the session open.
          yield* connection.terminate.pipe(Effect.delay("5 seconds"), Effect.forkIn(current.scope));
        }, lock.withPermit),
        stopSubagent: ({ nativeTaskId }) =>
          connection
            .request({ type: "cancel_subagent", subagentId: nativeTaskId })
            .pipe(Effect.asVoid, Effect.mapError(asProtocolError)),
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
              thread,
              providerThreadTurns,
              target.type === "thread_start" ? 0 : target.providerTurn.ordinal,
            );
            if (entryId) {
              const branch = yield* readBranch(connection);
              if (
                !branch.messages.some(
                  (message) => message.id === entryId && message.role === "user",
                )
              )
                return yield* protocolError("omp rollback point is not on this branch");
              yield* transition({ type: "navigate_tree", entryId, summarize: false });
            }
            const snapshot = yield* readSnapshot(
              connection,
              { ...thread, contextUsage: null, updatedAt: yield* DateTime.now },
              thread.appThreadId ?? threadId,
            );
            loaded = snapshot.providerThread;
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
            const source = yield* register(
              fork.sourceProviderThread.appThreadId ?? threadId,
              fork.sourceProviderThread,
            );
            let entryId: string | undefined;
            if (fork.providerTurnId) {
              const turns = fork.sourceProviderTurns ?? [];
              const target = turns.find((t) => t.id === fork.providerTurnId);
              if (!target) return yield* protocolError("Unknown omp fork point");
              const boundary = yield* firstDiscarded(source, turns, target.ordinal);
              if (boundary) {
                const { messages } = yield* readBranch(connection);
                const index = messages.findIndex((m) => m.id === boundary);
                if (index < 1) return yield* protocolError("omp fork point is not on this branch");
                entryId = messages[index - 1]!.id;
              }
            }
            const result = yield* transition({ type: "fork", ...(entryId ? { entryId } : {}) });
            const file = str(result, "sessionFile");
            if (!file || file === liveFile)
              return yield* protocolError("omp did not create a fork");
            liveFile = file;
            loaded = {
              ...(yield* freshThread(fork.targetThreadId, file)),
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
              cause,
            }),
        ),
      ),
  );
  return Adapter.ProviderAdapter.of({
    driver,
    instanceId,
    getCapabilities: Effect.fn("Omp.getCapabilities")(() => Effect.succeed(capabilities)),
    planSelectionTransition: Effect.fn("Omp.planSelectionTransition")(() =>
      Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession,
  });
});

export const OmpAdapterDriver: ProviderAdapterDriver<OmpSettings, OmpAdapterDriverEnv> = { create };
