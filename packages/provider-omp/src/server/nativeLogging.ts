import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  structuralProtocolMethod,
  summarizeNativeProtocolPayload,
} from "@t3tools/provider-core/server/nativeProtocolLogging";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { OMP_PROVIDER } from "./capabilities.ts";
import { type OmpFrameLog, str } from "./rpc.ts";

/** Many per second while the agent works, and each says no more than that it still does. */
const STREAMED = new Set([
  "message_update",
  "tool_execution_update",
  "subagent_event",
  "subagent_progress",
]);

/** Writes the order and shape of omp's frames to T3's provider log, never their contents. */
export const makeOmpFrameLog = (
  logger: ProviderEventLoggers.EventNdjsonLogger,
  threadId: ThreadId,
): OmpFrameLog =>
  // Runs for every frame, so it has no span of its own.
  Effect.fnUntraced(function* (direction, frame) {
    const type = str(frame, "type") ?? "";
    if (STREAMED.has(type)) return;
    const response = type === "response";
    const id = str(frame, "id");
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* logger.write(
      {
        observedAt: createdAt,
        event: {
          id: yield* randomUuidV4,
          kind: response ? "response" : direction === "sent" ? "request" : "notification",
          provider: OMP_PROVIDER,
          createdAt,
          threadId,
          payload: {
            method: structuralProtocolMethod(response ? (str(frame, "command") ?? "") : type),
            ...(id === undefined ? {} : { requestId: structuralProtocolMethod(id) }),
            ...(response ? { status: frame["success"] === true ? "succeeded" : "failed" } : {}),
            payload: summarizeNativeProtocolPayload(response ? frame["data"] : frame),
          },
        },
      },
      threadId,
    );
  });
