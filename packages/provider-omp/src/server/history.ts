import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { contentText } from "./activityItems.ts";
import { OMP_PROVIDER as driver } from "./capabilities.ts";
import { field, str, type OmpConnection, OmpRpcError } from "./rpc.ts";

export const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });

const invalidHistory = () =>
  new OmpRpcError({ operation: "get_entries", detail: "Could not verify the active omp branch" });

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

/** navigate_tree on a user message discards that input; fork instead includes the named message. */
export const firstDiscarded = Effect.fn("Omp.firstDiscarded")(function* (
  thread: OrchestrationV2ProviderThread,
  turns: readonly OrchestrationV2ProviderTurn[],
  keep: number,
) {
  const boundary = turns
    .filter((turn) => turn.ordinal > keep && turn.nativeTurnRef !== null)
    .sort((a, b) => a.ordinal - b.ordinal)[0];
  if (!boundary) return undefined;
  if (
    boundary.nativeTurnRef?.strength !== "strong" ||
    !boundary.nativeTurnRef.nativeId ||
    boundary.nativeThreadRef?.nativeId !== thread.nativeThreadRef?.nativeId
  )
    return yield* invalidHistory();
  return boundary.nativeTurnRef.nativeId;
});
