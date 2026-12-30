import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OMP_ACCOUNT_COMMAND } from "./account.ts";
import { OmpAdapterDriver } from "./adapter.ts";
import { OMP_USAGE_STATUS_KEY } from "./integration.ts";
import { APPROVE_PLAN, OMP_PLAN_COMMAND, OMP_PLAN_STATUS_KEY, REFINE_PLAN } from "./plan.ts";
import { OMP_SHELL_JOBS_STATUS_KEY } from "./shellJobs.ts";

type OmpRecord = Record<string, unknown>;

const JsonLine = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonLine = Schema.decodeSync(JsonLine);
const encodeJsonLine = Schema.encodeSync(JsonLine);

/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;

interface FakeOmpMessage {
  readonly role: "user" | "assistant";
  readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
  readonly stopReason?: string;
  readonly attribution?: string;
  readonly steering?: boolean;
}

interface FakeOmpEntry {
  readonly type: string;
  readonly id: string;
  readonly parentId: string | null;
  readonly timestamp?: string;
  readonly message?: FakeOmpMessage;
}

interface FakeOmpSession {
  readonly id: string;
  readonly file: string;
  readonly entries: Array<FakeOmpEntry>;
  leafId: string | null;
}

const textContent = (text: string) => [{ type: "text", text }];

/** Frames as omp 19.8.14 writes them, without the fields no host reads. */
export const omp = {
  agentStart: { type: "agent_start" },
  agentEnd: { type: "agent_end", messages: [], isTerminal: true, yielded: true },
  sessionSettled: { type: "session_settled" },
  approval: (id: string, toolCallId: string): OmpRecord => ({
    type: "extension_ui_request",
    id,
    method: "select",
    title: "Allow tool: bash\nCommand: echo hello",
    options: ["Approve", "Approve bash for this session", "Deny"],
    approval: true,
    toolCallId,
  }),
  planApproval: (id: string): OmpRecord => ({
    type: "extension_ui_request",
    id,
    method: "select",
    title: 'Approve plan "demo" and start implementation?\n\n# Demo\nwith a s3cret',
    options: [APPROVE_PLAN, REFINE_PLAN],
    approval: true,
    planFilePath: `/fake/${id}-plan.md`,
  }),
  toolStart: (toolCallId: string, toolName: string, args: OmpRecord): OmpRecord => ({
    type: "tool_execution_start",
    toolCallId,
    toolName,
    args,
  }),
  toolEnd: (toolCallId: string, toolName: string, text: string, details = {}): OmpRecord => ({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result: { content: textContent(text), details },
    isError: false,
  }),
  /** What T3's extension reports after each reply. */
  usage: (report: OmpRecord): OmpRecord => ({
    type: "extension_ui_request",
    id: "usage",
    method: "setStatus",
    statusKey: OMP_USAGE_STATUS_KEY,
    statusText: JSON.stringify(report),
  }),
  /** What T3's extension reports each time a command started with `&` starts or ends. */
  shellJobs: (...jobs: ReadonlyArray<readonly [id: string, label: string]>): OmpRecord => ({
    type: "extension_ui_request",
    id: "shell-jobs",
    method: "setStatus",
    statusKey: OMP_SHELL_JOBS_STATUS_KEY,
    statusText: JSON.stringify(jobs),
  }),
  /** The last update of a call whose process ran on as a background job. */
  jobEnd: (toolCallId: string, jobId: string, text: string, state = "completed"): OmpRecord => ({
    type: "tool_execution_update",
    toolCallId,
    toolName: "bash",
    partialResult: {
      content: textContent(text),
      details: { async: { state, jobId, type: "bash" } },
    },
  }),
};

interface RunEnd {
  readonly status?: "completed" | "aborted" | "error";
  readonly error?: OmpRecord;
  /** `false` leaves background work running: no `session_settled` until the test emits it. */
  readonly settled?: boolean;
}

export interface FakeOmpProcess {
  readonly args: ReadonlyArray<string>;
  readonly emit: (...records: ReadonlyArray<OmpRecord>) => Effect.Effect<void>;
  /** Streams one assistant message and records it in the session. */
  readonly say: (text: string) => Effect.Effect<void>;
  /** omp starts a run by itself, as it does when a service exits. */
  readonly startRun: Effect.Effect<void>;
  /** Yields the run: `agent_end`, then one `prompt_result` per open prompt, steers first. */
  readonly endRun: (end?: RunEnd) => Effect.Effect<void>;
  /** The process dies. */
  readonly crash: Effect.Effect<void>;
}

type Script = (record: OmpRecord, process: FakeOmpProcess) => Effect.Effect<void>;

export interface FakeOmpOptions {
  /** Replaces the default run, which replies `Reply to: <message>` and settles. */
  readonly onPrompt?: Script;
  /** Replaces the default steered reply. */
  readonly onSteer?: Script;
  /** Steers stay on the queue. */
  readonly leavesSteersUnread?: boolean;
  readonly onUiResponse?: Script;
  /** Replaces the response to a command. `undefined` keeps the default. */
  readonly respond?: (record: OmpRecord) => OmpRecord | undefined;
  /** Why omp does not turn plan mode on. */
  readonly planRefusal?: () => string | undefined;
  /** What T3's extension reports about a plan file. */
  readonly planText?: OmpRecord;
  /** The process starts but never writes `ready`. Resolves once it was spawned. */
  readonly hangReady?: Deferred.Deferred<void>;
}

export const makeFakeOmp = (options: FakeOmpOptions = {}) =>
  Effect.sync(() => {
    const sessions = new Map<string, FakeOmpSession>();
    /** What each live process has open. omp lets one process at a time write a session. */
    const open = new Set<{ session: FakeOmpSession }>();
    const requests: Array<OmpRecord> = [];
    const processes: Array<FakeOmpProcess> = [];
    let sequence = 0;

    const createSession = (entries: ReadonlyArray<FakeOmpEntry>, leafId: string | null) => {
      const ordinal = ++sequence;
      const session: FakeOmpSession = {
        id: `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`,
        file: `/fake/.omp/agent/sessions/workspace/session-${ordinal}.jsonl`,
        entries: [...entries],
        leafId,
      };
      sessions.set(session.file, session);
      return session;
    };
    // OMP writes such entries before the first message, so no user message is the root.
    const createEmptySession = () => {
      const id = `model-${++sequence}`;
      return createSession([{ type: "model_change", id, parentId: null }], id);
    };
    const append = Effect.fnUntraced(function* (session: FakeOmpSession, message: FakeOmpMessage) {
      const id = `entry-${++sequence}`;
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      session.entries.push({ type: "message", id, parentId: session.leafId, timestamp, message });
      session.leafId = id;
    });
    const findSession = (ref: unknown) =>
      [...sessions.values()].find((session) => session.file === ref || session.id === ref);
    const pathTo = (session: FakeOmpSession, leafId: string | null) => {
      const path: Array<FakeOmpEntry> = [];
      for (let id = leafId; id !== null;) {
        const entry = session.entries.find((candidate) => candidate.id === id);
        if (entry === undefined) break;
        path.unshift(entry);
        id = entry.parentId;
      }
      return path;
    };

    const spawnProcess = Effect.fn("FakeOmp.spawn")(function* (args: ReadonlyArray<string>) {
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const option = (name: string) => {
        const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
        const arg = args[index];
        return arg === name ? args[index + 1] : arg?.slice(name.length + 1);
      };
      const forkedFrom = findSession(option("--fork"));
      const s = {
        session:
          forkedFrom === undefined
            ? (findSession(option("--resume") ?? option("--session")) ?? createEmptySession())
            : createSession(pathTo(forkedFrom, forkedFrom.leafId), forkedFrom.leafId),
        name: undefined as string | undefined,
        model: option("--model"),
        thinkingLevel: option("--thinking") ?? "off",
        running: false,
        settled: true,
        planning: false,
        /** Accepted prompts without a `prompt_result` yet, oldest first. */
        openPrompts: [] as Array<unknown>,
        stdin: "",
      };
      open.add(s);
      const isHeldElsewhere = (session: FakeOmpSession) =>
        [...open].some((other) => other !== s && other.session === session);
      const decoder = new TextDecoder();

      const emit = Effect.fn("FakeOmp.emit")(function* (...records: ReadonlyArray<OmpRecord>) {
        for (const record of records)
          yield* Queue.offer(stdout, new TextEncoder().encode(`${encodeJsonLine(record)}\n`));
      });
      const exit = Effect.fn("FakeOmp.exit")(function* (code: number) {
        open.delete(s);
        yield* Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(code));
        yield* Queue.end(stdout);
      });
      const message = Effect.fn("FakeOmp.message")(function* (
        body: FakeOmpMessage,
        updates: ReadonlyArray<OmpRecord> = [],
      ) {
        const messageId = `msg-${++sequence}`;
        yield* append(s.session, body);
        yield* emit(
          { type: "message_start", message: body, messageId },
          ...updates.map((assistantMessageEvent) => ({
            type: "message_update",
            assistantMessageEvent,
            message: body,
            messageId,
          })),
          { type: "message_end", message: body, messageId },
        );
      });
      const say = (text: string) =>
        message({ role: "assistant", content: textContent(text), stopReason: "stop" }, [
          { type: "text_start", contentIndex: 0 },
          { type: "text_delta", contentIndex: 0, delta: text },
          { type: "text_end", contentIndex: 0, content: text },
        ]);
      const settlePrompts = Effect.fn("FakeOmp.settlePrompts")(function* (end: RunEnd) {
        s.settled = end.settled ?? true;
        for (const id of s.openPrompts.splice(0).reverse())
          yield* emit({
            type: "prompt_result",
            id,
            agentInvoked: true,
            status: end.status ?? "completed",
            sessionSettled: s.settled,
            ...(end.error === undefined ? {} : { error: end.error }),
          });
        if (s.settled) yield* emit(omp.sessionSettled);
      });
      const endRun = Effect.fn("FakeOmp.endRun")(function* (end: RunEnd = {}) {
        s.running = false;
        yield* emit(
          end.settled === false
            ? { ...omp.agentEnd, isTerminal: false, awaitingAsyncWork: true }
            : omp.agentEnd,
        );
        yield* settlePrompts(end);
      });
      const startRun = Effect.suspend(() => {
        s.running = true;
        s.settled = false;
        return emit(omp.agentStart);
      });
      const process: FakeOmpProcess = { args, emit, say, startRun, endRun, crash: exit(1) };
      yield* Effect.addFinalizer(() => {
        processes.splice(processes.indexOf(process), 1);
        return exit(0);
      });

      const respond = (record: OmpRecord): OmpRecord => {
        const base = { id: record.id, type: "response", command: record.type, success: true };
        const fail = (error: string) => ({ ...base, success: false, error });
        switch (record.type) {
          case "negotiate_protocol":
            return { ...base, data: { protocolVersion: record.protocolVersion } };
          case "get_state": {
            const slash = s.model?.indexOf("/") ?? -1;
            return {
              ...base,
              data: {
                ...(s.model === undefined || slash === -1
                  ? {}
                  : { model: { provider: s.model.slice(0, slash), id: s.model.slice(slash + 1) } }),
                thinkingLevel: s.thinkingLevel,
                isStreaming: s.running,
                planModeEnabled: s.planning,
                isCompacting: false,
                isSettled: s.settled,
                hasPendingAsyncWork: !s.running && !s.settled,
                sessionFile: s.session.file,
                sessionId: s.session.id,
                ...(s.name === undefined ? {} : { sessionName: s.name }),
                messageCount: s.session.entries.filter(({ type }) => type === "message").length,
                queuedMessageCount: 0,
                queuedMessages: { steering: [], followUp: [] },
              },
            };
          }
          case "set_model":
            s.model = `${String(record.provider)}/${String(record.modelId)}`;
            return { ...base, data: { provider: record.provider, id: record.modelId } };
          case "set_session_name":
            s.name = String(record.name);
            return base;
          case "set_label": {
            const id = `label-${++sequence}`;
            s.session.entries.push({ type: "label", id, parentId: s.session.leafId });
            s.session.leafId = id;
            return base;
          }
          case "get_session_lease": {
            const held = [...open].map(({ session }) => session.id);
            const ids = Array.isArray(record.sessionIds) ? record.sessionIds : [];
            return { ...base, data: { held: ids.filter((id) => held.includes(id)), unknown: [] } };
          }
          case "resume":
            return s.session.entries.some(({ type }) => type === "message")
              ? base
              : fail("Nothing to resume");
          case "set_thinking_level":
            s.thinkingLevel = String(record.level);
            return base;
          case "get_available_models":
            return { ...base, data: { models: [] } };
          case "get_available_commands":
            return { ...base, data: { commands: [{ name: OMP_ACCOUNT_COMMAND }] } };
          case "get_subagents":
            return { ...base, data: { subagents: [] } };
          case "get_session_stats":
            return { ...base, data: {} };
          case "get_messages":
            return {
              ...base,
              data: {
                messages: pathTo(s.session, s.session.leafId).flatMap((e) => e.message ?? []),
              },
            };
          case "get_entries": {
            const { entries, leafId } = s.session;
            if (record.since === undefined) return { ...base, data: { entries, leafId } };
            const index = entries.findIndex(({ id }) => id === record.since);
            return index === -1
              ? { ...fail(`Entry not found: ${String(record.since)}`), code: "unknown_since" }
              : { ...base, data: { entries: entries.slice(index + 1), leafId } };
          }
          case "new_session":
            s.planning = false;
            s.session = createEmptySession();
            return { ...base, data: { cancelled: false } };
          case "switch_session": {
            const target = findSession(record.sessionPath ?? record.sessionId);
            if (target === undefined && record.sessionId !== undefined)
              return fail(`Session "${String(record.sessionId)}" not found`);
            s.planning = false;
            if (target !== undefined && isHeldElsewhere(target)) {
              s.session = createSession(target.entries, target.entries.at(-1)?.id ?? null);
              return { ...base, data: { cancelled: false } };
            }
            // The file does not name the head: omp takes its last entry.
            if (target !== undefined) target.leafId = target.entries.at(-1)?.id ?? null;
            // omp starts an empty session at a path it does not find, and reports success.
            s.session = target ?? { ...createEmptySession(), file: String(record.sessionPath) };
            return { ...base, data: { cancelled: false } };
          }
          case "fork":
          case "branch":
          case "navigate_tree": {
            if (s.running) return { ...fail("Session is busy"), code: "session_busy" };
            const entryId = record.entryId ?? s.session.leafId;
            const entry = s.session.entries.find(({ id }) => id === entryId);
            if (entry === undefined || (record.type !== "navigate_tree" && !entry.message))
              return fail(`Invalid entry: ${String(entryId)}`);
            const isUser = entry.message?.role === "user";
            if (record.type === "branch" && !isUser) return fail("Not a user message");
            // Only `fork` keeps the entry it is given when that is a user message.
            const leafId = record.type !== "fork" && isUser ? entry.parentId : entry.id;
            if (record.type === "navigate_tree") s.session.leafId = leafId;
            else s.session = createSession(pathTo(s.session, leafId), leafId);
            return { ...base, data: { cancelled: false } };
          }
          case "abort_and_restore_queue":
            return { ...base, data: { steering: [], followUp: [] } };
          case "prompt":
            if (
              /^\/(?:jobs kill |plan (?:on|off)$|t3-plan |t3-account )/.test(String(record.message))
            )
              return { ...base, data: { agentInvoked: false } };
            return s.running && record.streamingBehavior === undefined
              ? fail("Agent is already processing. Specify streamingBehavior.")
              : base;
          default:
            return base;
        }
      };

      const handle = Effect.fn("FakeOmp.handle")(function* (record: OmpRecord) {
        requests.push(record);
        if (record.type === "extension_ui_response") {
          if (options.onUiResponse !== undefined) yield* options.onUiResponse(record, process);
          return;
        }
        const isAbort = record.type === "abort" || record.type === "abort_and_restore_queue";
        const wasRunning = s.running;
        if (isAbort && !s.settled) {
          s.running = false;
          yield* emit(omp.agentEnd);
        }
        const response = options.respond?.(record) ?? respond(record);
        const isSteer = wasRunning && (record.type === "steer" || record.type === "prompt");
        if (String(record.message).startsWith("/jobs kill "))
          yield* emit({ type: "command_output", text: "Cancelled 1 background job." });
        const plan = /^\/plan (.+)$/.exec(String(record.message))?.[1];
        if (plan !== undefined) {
          const refusal = plan === "off" ? undefined : options.planRefusal?.();
          s.planning = plan !== "off" && refusal === undefined;
          if (plan === "on" || plan === "off")
            yield* emit({ type: "command_output", text: refusal ?? `Plan mode ${plan}.` });
        }
        if (String(record.message).startsWith(`/${OMP_PLAN_COMMAND} `)) {
          const { id } = decodeJsonLine(String(record.message).slice(OMP_PLAN_COMMAND.length + 2));
          yield* emit({
            type: "extension_ui_request",
            id: "plan-text",
            method: "setStatus",
            statusKey: OMP_PLAN_STATUS_KEY,
            statusText: encodeJsonLine({ id, ...(options.planText ?? { text: `# Plan ${id}` }) }),
          });
        }
        yield* emit(response);
        if (isAbort && !s.settled) yield* settlePrompts({ status: "aborted" });
        if (response.success !== true || response.data !== undefined) return;
        if (record.type === "resume") {
          yield* startRun;
          yield* say("Continued");
          return yield* endRun();
        }
        if (record.type !== "prompt" && record.type !== "steer") return;

        if (record.type === "prompt") s.openPrompts.push(record.id);
        s.settled = false;
        if (!isSteer) {
          s.running = true;
          yield* emit(omp.agentStart);
        }
        if (isSteer && options.leavesSteersUnread) return;
        yield* emit({ type: "turn_start" });
        yield* message({
          role: "user",
          content: textContent(String(record.message)),
          attribution: "user",
          ...(isSteer ? { steering: true } : {}),
        });
        const script = isSteer ? options.onSteer : options.onPrompt;
        if (script !== undefined) return yield* script(record, process);
        yield* say(`Reply to: ${String(record.message)}`);
        yield* endRun();
      });

      const onStdin = Effect.fn("FakeOmp.onStdin")(function* (chunk: Uint8Array) {
        const lines = (s.stdin + decoder.decode(chunk, { stream: true })).split("\n");
        s.stdin = lines.pop() ?? "";
        for (const line of lines) if (line.length > 0) yield* handle(decodeJsonLine(line));
      });

      processes.push(process);
      if (options.hangReady === undefined) {
        yield* emit({
          type: "ready",
          protocolVersion: 1,
          supportedProtocolVersions: [1, 2],
          maxFrameBytes: 1_048_576,
          maxReassembledFrameBytes: 67_108_864,
        });
        yield* emit({ type: "available_commands_update", commands: [{ name: OMP_PLAN_COMMAND }] });
      } else yield* Deferred.succeed(options.hangReady, undefined);

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(FAKE_PID),
        exitCode: Deferred.await(exitCode),
        exitStatus: Deferred.await(exitCode).pipe(
          Effect.map((code) => ({ _tag: "Exited" as const, code })),
        ),
        isRunning: Deferred.isDone(exitCode).pipe(Effect.map((done) => !done)),
        kill: () => exit(0),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach(onStdin),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    });

    return {
      spawner: ChildProcessSpawner.make((command) =>
        spawnProcess(ChildProcess.isStandardCommand(command) ? command.args.map(String) : []),
      ),
      requestsOf: (...types: ReadonlyArray<string>) =>
        requests.filter((record) => types.includes(String(record.type))),
      hasSession: (file: string) => sessions.has(file),
      sessionId: (file: string) => sessions.get(file)?.id,
      deleteSession: (file: string) => void sessions.delete(file),
      /** The newest process whose session is open. */
      process: () => processes.at(-1)!,
      /** User message texts on each session's active branch, one list per session that has any. */
      userTexts: () =>
        [...sessions.values()].flatMap((session) => {
          const texts = pathTo(session, session.leafId).flatMap(({ message }) =>
            message?.role === "user" ? message.content.map(({ text }) => text) : [],
          );
          return texts.length === 0 ? [] : [texts];
        }),
    };
  });

export interface FakeOmp {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly requestsOf: (...types: readonly string[]) => OmpRecord[];
  readonly hasSession: (file: string) => boolean;
  readonly sessionId: (file: string) => string | undefined;
  readonly deleteSession: (file: string) => void;
  readonly process: () => FakeOmpProcess;
  readonly userTexts: () => string[][];
}

export const makeFakeOmpAdapter = (
  fake: FakeOmp,
  offer: (
    request: ProviderContinuationRequests.ProviderContinuationRequest,
  ) => Effect.Effect<unknown> = () => Effect.void,
) =>
  OmpAdapterDriver.create({
    instanceId: ProviderInstanceId.make("omp-contract"),
    displayName: undefined,
    enabled: true,
    environment: [],
    config: { enabled: true, binaryPath: "omp", launchArgs: "", customModels: [] },
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provideService(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: (request) => offer(request).pipe(Effect.asVoid),
      take: Effect.never,
    }),
    Effect.updateService(FileSystem.FileSystem, (fs) => ({
      ...fs,
      exists: (file) =>
        file.startsWith("/fake/") ? Effect.succeed(fake.hasSession(file)) : fs.exists(file),
      stream: (file, options) =>
        file.startsWith("/fake/")
          ? Stream.make(
              new TextEncoder().encode(
                `${encodeJsonLine({ type: "session", id: fake.sessionId(file) })}\n`,
              ),
            )
          : fs.stream(file, options),
      remove: (file, options) =>
        file.startsWith("/fake/")
          ? Effect.sync(() => fake.deleteSession(file))
          : fs.remove(file, options),
    })),
  );
