import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { contentText } from "./activityItems.ts";
import { OMP_PROVIDER as driver } from "./capabilities.ts";
import { field, str, type OmpConnection, OmpRpcError } from "./rpc.ts";

export const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });

const invalidHistory = () =>
  new OmpRpcError({ operation: "get_entries", detail: "Could not verify the active omp branch" });

const HEADER_BYTES = 64 * 1024;
const decodeHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("session"), id: Schema.String })),
);

/** The id in a session file's header, which can differ from the one in its name. */
export const readSessionId = Effect.fn("Omp.readSessionId")(
  function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const head = yield* fs
      .stream(file, { bytesToRead: HEADER_BYTES })
      .pipe(Stream.decodeText, Stream.mkString);
    for (const line of head.split("\n", 3)) {
      const header = decodeHeader(line);
      if (Option.isSome(header)) return header.value.id;
    }
    return undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/** get_entries is append order, including discarded branches. Follow parents from the active leaf. */
export const readBranch = Effect.fn("Omp.readBranch")(function* (
  connection: OmpConnection,
  since?: string,
) {
  const data = yield* connection.request({ type: "get_entries", ...(since ? { since } : {}) });
  const entries = field(data, "entries");
  const leaf = field(data, "leafId");
  if (!Array.isArray(entries) || (leaf !== null && typeof leaf !== "string"))
    return yield* invalidHistory();
  let head: unknown = leaf;
  const messages: Array<{
    id: string;
    role: string;
    message: unknown;
    timestamp: string | undefined;
  }> = [];
  for (let i = entries.length - 1; i >= 0 && head !== null && head !== since; --i) {
    const entry: unknown = entries[i];
    if (typeof head !== "string" || head !== str(entry, "id")) continue;
    if (field(entry, "type") === "message") {
      const message = field(entry, "message");
      messages.push({
        id: head,
        role: str(message, "role") ?? "",
        message,
        timestamp: str(entry, "timestamp"),
      });
    }
    head = field(entry, "parentId");
  }
  if (head !== (since ?? null)) return yield* invalidHistory();
  return { leaf, messages: messages.reverse() };
});

export const readSnapshot = Effect.fn("Omp.readSnapshot")(function* (
  connection: OmpConnection,
  thread: OrchestrationV2ProviderThread,
  threadId: ThreadId,
) {
  const branch = yield* readBranch(connection);
  const messages: OrchestrationV2ConversationMessage[] = [];
  for (const { id, role, message, timestamp } of branch.messages) {
    if (role !== "user" && role !== "assistant") continue;
    const text = contentText(field(message, "content"));
    if (!text) continue;
    const at = timestamp
      ? Option.getOrElse(DateTime.make(timestamp), () => thread.createdAt)
      : thread.createdAt;
    messages.push({
      id: IdAllocator.derive.messageFromProviderItem({
        driver,
        nativeItemId: `${thread.id}:${id}`,
      }),
      threadId,
      role,
      text,
      runId: null,
      nodeId: null,
      createdBy: role === "user" ? "user" : "agent",
      creationSource: "provider",
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    });
  }
  return {
    providerThread: {
      ...thread,
      nativeConversationHeadRef: branch.leaf ? nativeRef(branch.leaf) : null,
    },
    messages,
    runtimeRequests: [],
  };
});

/**
 * The first message of the turns after `keep`, on the branch omp has open. A running turn has not
 * learned its own yet.
 */
export const firstDiscarded = Effect.fn("Omp.firstDiscarded")(function* (
  connection: OmpConnection,
  thread: OrchestrationV2ProviderThread,
  turns: readonly OrchestrationV2ProviderTurn[],
  keep: number,
) {
  const known = turns
    .filter((turn) => turn.nativeTurnRef !== null && turn.status !== "running")
    .sort((a, b) => a.ordinal - b.ordinal);
  const index = known.findIndex((turn) => turn.ordinal > keep);
  const boundary = known[index];
  if (!boundary) return undefined;
  // Turns from when omp ran over ACP name the session by its id, or not at all.
  if (
    boundary.nativeTurnRef?.driver === driver &&
    boundary.nativeThreadRef?.nativeId !== thread.nativeThreadRef?.nativeId
  )
    return yield* invalidHistory();
  if (boundary.nativeTurnRef?.strength === "strong" && boundary.nativeTurnRef.nativeId)
    return boundary.nativeTurnRef.nativeId;
  // omp died in that turn, so nobody read where it began: with the first message after the turn
  // before it, or none if omp saved nothing more. Both clocks are this machine's.
  const last = known[index - 1]?.completedAt;
  const from = last ? DateTime.add(last, { milliseconds: 1 }) : boundary.startedAt;
  if (!from) return yield* invalidHistory();
  const { messages } = yield* readBranch(connection);
  return messages.find(
    ({ timestamp }) => timestamp && Date.parse(timestamp) >= DateTime.toEpochMillis(from),
  )?.id;
});
