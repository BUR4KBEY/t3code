import {
  appendStderrTail,
  sanitizeStderrExcerpt,
  STDERR_TAIL_MAX_CHARS,
} from "@t3tools/provider-core/server/stderr";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeFolderNames } from "./folderNames.ts";

export type Frame = Record<string, unknown>;
export const field = (input: unknown, key: string): unknown =>
  Predicate.isObject(input) ? input[key] : undefined;
export function str(input: unknown, key: string) {
  const value = field(input, key);
  return typeof value === "string" ? value : undefined;
}
export function num(input: unknown, key: string) {
  const value = field(input, key);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export class OmpRpcError extends Schema.TaggedError<OmpRpcError>()("OmpRpcError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `omp RPC ${this.operation}: ${this.detail}`;
  }
}

/** Why omp ended: its exit code and the last of what it wrote to stderr, without secrets. */
export function ompExitReason(code: number | undefined, stderr: string, homeDirectory: string) {
  // The cut can go through a secret, which the filter would then not recognize.
  const whole = stderr.length < STDERR_TAIL_MAX_CHARS ? stderr : stderr.replace(/^.*\n?/, "");
  const output = sanitizeStderrExcerpt(whole, homeDirectory);
  const exit = code === undefined ? "omp stopped unexpectedly" : `omp exited with code ${code}`;
  return output ? `${exit}:\n${output}` : exit;
}

const encodeFrame = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_MESSAGE_BYTES = 64 * MAX_FRAME_BYTES;
const parse = (json: string): Frame => {
  const record: unknown = JSON.parse(json);
  if (!Predicate.isObject(record) || typeof record["type"] !== "string")
    throw new Error("Invalid omp frame");
  return record;
};

/** v2 chunks are consecutive physical lines of one UTF-8 JSON object, not independent events. */
export function makeOmpDecoder() {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const folderNames = makeFolderNames();
  let partial = "";
  let pending:
    | { id: string; next: number; count: number; buffer: Buffer; offset: number }
    | undefined;
  function accept(line: string): Frame | undefined {
    const frame = parse(folderNames.restore(line));
    if (frame["type"] !== "rpc_chunk") {
      if (pending) throw new Error("Interrupted omp frame");
      return folderNames.learn(frame) ? undefined : frame;
    }
    const id = str(frame, "chunkId");
    const size = num(frame, "byteLength");
    const count = num(frame, "count");
    const data = str(frame, "data");
    if (
      !id ||
      !size ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > MAX_MESSAGE_BYTES ||
      !count ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > size ||
      !data ||
      data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    )
      throw new Error("Invalid omp chunk");
    pending ??= { id, count, next: 0, buffer: Buffer.allocUnsafe(size), offset: 0 };
    const part = pending;
    const bytes = Buffer.byteLength(data, "base64");
    if (
      id !== part.id ||
      size !== part.buffer.length ||
      count !== part.count ||
      part.next !== frame["index"] ||
      part.offset + bytes > size ||
      part.buffer.write(data, part.offset, "base64") !== bytes
    ) {
      throw new Error("Mismatched omp chunk");
    }
    part.offset += bytes;
    if (++part.next < count) return undefined;
    pending = undefined;
    if (part.offset !== size) throw new Error("Incomplete omp frame");
    return parse(
      folderNames.restore(new TextDecoder("utf-8", { fatal: true }).decode(part.buffer)),
    );
  }
  return (chunk: Uint8Array) => {
    const frames: Frame[] = [];
    const text = partial + decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
      if (end - start > MAX_FRAME_BYTES) throw new Error("Oversized omp frame");
      if (end > start) {
        const frame = accept(text.slice(start, end));
        if (frame) frames.push(frame);
      }
      start = end + 1;
    }
    partial = text.slice(start);
    if (partial.length > MAX_FRAME_BYTES) throw new Error("Oversized omp frame");
    return frames;
  };
}

/** Called for each frame in either direction. */
export type OmpFrameLog = (direction: "sent" | "received", frame: Frame) => Effect.Effect<void>;

export interface OmpConnection {
  readonly pid: number;
  readonly request: (frame: Frame, timeoutMs?: number) => Effect.Effect<unknown, OmpRpcError>;
  readonly send: (frame: Frame) => Effect.Effect<void, OmpRpcError>;
  readonly events: Queue.Queue<Frame, OmpRpcError>;
  readonly terminate: Effect.Effect<void>;
}

export const makeOmpConnection = Effect.fn("OmpRpc.connect")(function* (options: {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  hold?: (pid: number) => Effect.Effect<void>;
  log?: OmpFrameLog;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const log: OmpFrameLog = options.log ?? (() => Effect.void);
  const spawnError = (cause: unknown) =>
    new OmpRpcError({ operation: "spawn", detail: "Could not start omp", cause });
  const command = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError(spawnError));
  const child = yield* spawner
    .spawn(
      ChildProcess.make(command.command, command.args, {
        cwd: options.cwd,
        env: options.env,
        extendEnv: false,
        shell: command.shell,
        forceKillAfter: "2 seconds",
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError(spawnError));
  if (options.hold) yield* options.hold(Number(child.pid));
  const incoming = yield* Queue.unbounded<Frame, OmpRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array>();
  const pending = new Map<string, Deferred.Deferred<unknown, OmpRpcError>>();
  const ready = yield* Deferred.make<Frame, OmpRpcError>();
  let opening = true;
  let stopped: OmpRpcError | undefined;
  const close = Effect.fn("OmpRpc.close")(function* (error: OmpRpcError) {
    if (stopped) return;
    stopped = error;
    yield* Deferred.fail(ready, error);
    for (const waiter of pending.values()) yield* Deferred.fail(waiter, error);
    yield* Queue.fail(incoming, error);
    yield* Queue.shutdown(outgoing);
  });
  const send = Effect.fn("OmpRpc.send")(function* (frame: Frame) {
    if (stopped) return yield* stopped;
    const json = yield* encodeFrame(frame).pipe(
      Effect.mapError(
        (cause) => new OmpRpcError({ operation: "write", detail: "Invalid request", cause }),
      ),
    );
    const line = Buffer.from(`${json}\n`);
    if (line.length > MAX_MESSAGE_BYTES)
      return yield* new OmpRpcError({
        operation: "write",
        detail: "Message exceeds omp's 64 MiB limit",
      });
    if (!(yield* Queue.offer(outgoing, line)))
      return yield* new OmpRpcError({ operation: "write", detail: "omp disconnected" });
    yield* log("sent", frame);
  });
  // The reader must keep resolving requests while a turn handler waits on get_state or get_entries.
  const route = Effect.fnUntraced(function* (frame: Frame) {
    const type = frame["type"];
    yield* log("received", frame);
    if (type === "ready") return yield* Deferred.succeed(ready, frame).pipe(Effect.asVoid);
    // A startup extension can block negotiation before the adapter can service dialogs.
    if (opening && type === "extension_ui_request" && typeof frame["id"] === "string")
      return yield* send({ type: "extension_ui_response", id: frame["id"], cancelled: true });
    const waiter = type === "response" ? pending.get(str(frame, "id") ?? "") : undefined;
    if (!waiter) {
      yield* Queue.offer(incoming, frame);
    } else if (frame["success"] === true) {
      yield* Deferred.succeed(waiter, frame["data"]);
    } else {
      yield* Deferred.fail(
        waiter,
        new OmpRpcError({
          operation: str(frame, "command") ?? "request",
          detail: str(frame, "error")?.slice(0, 1024) || "Command failed",
        }),
      );
    }
  });
  const decode = makeOmpDecoder();
  let stderr = "";
  const stderrRead = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderr = appendStderrTail(stderr, chunk);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  const disconnected = Effect.fn("OmpRpc.disconnected")(function* (cause?: unknown) {
    // omp's streams end before its exit is known, and a process it started can keep stderr open.
    const code = yield* child.exitCode.pipe(
      Effect.option,
      Effect.timeoutOption("1 second"),
      Effect.map(Option.flatten),
    );
    yield* Fiber.await(stderrRead).pipe(Effect.timeoutOption("250 millis"));
    yield* close(
      new OmpRpcError({
        operation: "transport",
        detail: ompExitReason(Option.getOrUndefined(code), stderr, homeDirectory),
        cause,
      }),
    );
  });
  yield* child.stdout.pipe(
    Stream.runForEach((chunk) =>
      Effect.try({
        try: () => decode(chunk),
        catch: (cause) =>
          new OmpRpcError({ operation: "decode", detail: "Invalid omp RPC frame", cause }),
      }).pipe(Effect.flatMap((frames) => Effect.forEach(frames, route, { discard: true }))),
    ),
    Effect.matchEffect({
      onFailure: (error) => (error._tag === "OmpRpcError" ? close(error) : disconnected(error)),
      onSuccess: () => disconnected(),
    }),
    Effect.forkScoped,
  );
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catch(disconnected),
    Effect.forkScoped,
  );
  yield* child.exitCode.pipe(
    Effect.matchEffect({ onFailure: disconnected, onSuccess: () => disconnected() }),
    Effect.forkScoped,
  );
  let sequence = 0;
  const request = Effect.fn("OmpRpc.request")(function* (frame: Frame, timeoutMs = 30_000) {
    const id = str(frame, "id") ?? `rpc-${++sequence}`;
    const waiter = yield* Deferred.make<unknown, OmpRpcError>();
    pending.set(id, waiter);
    return yield* send({ ...frame, id }).pipe(
      Effect.andThen(Deferred.await(waiter)),
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new OmpRpcError({
              operation: String(frame["type"]),
              detail: "omp did not respond in time",
            }),
          ),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(id))),
    );
  });
  const hello = yield* Deferred.await(ready).pipe(
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () =>
        Effect.fail(new OmpRpcError({ operation: "ready", detail: "omp did not start in time" })),
    }),
  );
  const versions = hello["supportedProtocolVersions"];
  if (Array.isArray(versions) && versions.includes(2))
    yield* request({ type: "negotiate_protocol", protocolVersion: 2 });
  // By default every message_update repeats the whole message so far. Delta frames keep every field
  // T3 reads, so an older omp that refuses or ignores the option only costs more bytes.
  const filter = yield* request({
    type: "set_event_filter",
    events: null,
    messageUpdates: "delta",
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (str(filter, "messageUpdates") !== "delta")
    yield* Effect.logDebug("omp does not support delta message updates.");
  opening = false;
  return {
    send,
    request,
    events: incoming,
    pid: Number(child.pid),
    terminate: child.kill({ forceKillAfter: "2 seconds" }).pipe(Effect.ignore),
  };
});
