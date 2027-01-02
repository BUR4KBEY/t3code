import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2LinkedSender,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const TITLE_MAX_LENGTH = 200;

/**
 * The thread a user started that `thread` works for. `lineage.rootThreadId` leads there from a
 * subagent or a fork, `launchedFrom` from a thread an agent launched, and a linked environment
 * names the root of what it starts here. A scheduled run has none of them, so it is its own root.
 */
export const rootThreadOf = Effect.fn("RootThread.rootThreadOf")(function* (
  thread: OrchestrationV2AppThread,
  environmentId: EnvironmentId,
  find: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null>,
): Effect.fn.Return<OrchestrationV2LinkedSender> {
  const seen = new Set<ThreadId>();
  let current = thread;
  while (true) {
    seen.add(current.id);
    const { lineage, linkedRoot, delegatedFrom, launchedFrom } = current;
    let next: ThreadId | undefined;
    if (lineage.rootThreadId !== current.id) {
      next = lineage.rootThreadId;
    } else {
      if (linkedRoot != null) return linkedRoot;
      // An environment that doesn't name the root yet still names the thread that asked.
      if (delegatedFrom != null) return delegatedFrom;
      if (launchedFrom?.environmentId != null && launchedFrom.environmentId !== environmentId) {
        return {
          environmentId: launchedFrom.environmentId,
          threadId: launchedFrom.threadId,
          title: launchedFrom.title ?? current.title,
        };
      }
      next = launchedFrom?.threadId;
    }
    if (next === undefined || seen.has(next)) {
      return { environmentId, threadId: current.id, title: current.title };
    }
    const found = yield* find(next);
    if (found === null) return { environmentId, threadId: next, title: current.title };
    current = found;
  }
});

/** The name of a job for its agents, and for the apps that talk to repopass about it. */
export const jobNameOf = (root: OrchestrationV2LinkedSender) =>
  `${root.environmentId}/${root.threadId}`;

/**
 * The scheduled task a thread runs for: the one that sent its newest prompt, for a task that
 * continues a thread, or else the one that started it. Reads two rows, because every turn asks.
 */
const scheduledTaskOf = Effect.fn("RootThread.scheduledTaskOf")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [newest] = yield* sql<{ readonly task: string | null }>`
    SELECT json_extract(payload_json, '$.scheduledTaskId') AS task
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} AND role = 'user'
    ORDER BY created_at DESC, message_id DESC LIMIT 1
  `;
  if (newest?.task) return newest.task;
  const [first] = yield* sql<{ readonly task: string | null }>`
    SELECT json_extract(payload_json, '$.scheduledTaskId') AS task
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} AND role = 'user'
    ORDER BY created_at, message_id LIMIT 1
  `;
  return first?.task ?? "";
});

/** @public */
export const policyRootThread = (root: OrchestrationV2LinkedSender, scheduledTask = "") => {
  const title = root.title.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return {
    id: jobNameOf(root),
    title: Redacted.make(Array.from(title).slice(0, TITLE_MAX_LENGTH).join("")),
    scheduledTask: Redacted.make(scheduledTask),
  };
};

/** Names the root thread in the policy, for the environment of the agents. */
export const layerRuntimePolicy: Layer.Layer<
  RuntimePolicy.RuntimePolicyV2,
  never,
  | RuntimePolicy.RuntimePolicyV2
  | ProjectionStore.ProjectionStoreV2
  | ServerEnvironment.ServerEnvironmentIdentity
  | SqlClient.SqlClient
> = Layer.effect(
  RuntimePolicy.RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicy.RuntimePolicyV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const sql = yield* SqlClient.SqlClient;
    return RuntimePolicy.RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithRootThread")(function* (input) {
        const policy = yield* base.resolve(input);
        if (input.includeWorkspace === false) return policy;
        const here = yield* identity.getEnvironmentId;
        const root = yield* rootThreadOf(input.thread, here, (threadId) =>
          projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null)),
        );
        // The task of a linked environment means nothing to the machine that this one is.
        const scheduledTask =
          root.environmentId === here
            ? yield* scheduledTaskOf(sql, root.threadId).pipe(Effect.orElseSucceed(() => ""))
            : "";
        return { ...policy, rootThread: policyRootThread(root, scheduledTask) };
      }),
    });
  }),
);
