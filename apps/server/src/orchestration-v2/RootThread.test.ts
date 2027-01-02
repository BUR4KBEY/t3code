import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { policyRootThread, rootThreadOf } from "./RootThread.ts";

const here = EnvironmentId.make("here");

const makeThread = (
  name: string,
  {
    root,
    ...origin
  }: Partial<Pick<OrchestrationV2AppThread, "launchedFrom" | "delegatedFrom" | "linkedRoot">> & {
    readonly root?: string;
  } = {},
) =>
  ({
    id: ThreadId.make(name),
    title: `Title of ${name}`,
    lineage: {
      parentThreadId: root === undefined ? null : ThreadId.make(root),
      relationshipToParent: root === undefined ? null : "subagent",
      rootThreadId: ThreadId.make(root ?? name),
    },
    ...origin,
  }) as OrchestrationV2AppThread;

const launchedBy = (name: string) => ({ launchedFrom: { threadId: ThreadId.make(name) } });
const laptop = (name: string) => ({
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make(name),
  title: `Laptop ${name}`,
});

it.effect("finds the thread the user started, through launches, subagents and links", () =>
  Effect.gen(function* () {
    const threads = [
      makeThread("user"),
      makeThread("worker", launchedBy("user")),
      makeThread("worker-child", { root: "worker" }),
      makeThread("second", launchedBy("worker-child")),
      makeThread("orphan", launchedBy("gone")),
      makeThread("loop-a", launchedBy("loop-b")),
      makeThread("loop-b", launchedBy("loop-a")),
      makeThread("linked", { delegatedFrom: laptop("parent"), linkedRoot: laptop("job") }),
      makeThread("linked-child", { root: "linked" }),
      makeThread("old-peer", { launchedFrom: laptop("parent") }),
    ];
    const find = (id: string) => threads.find((thread) => thread.id === id) ?? null;
    for (const [name, id, title] of [
      ["user", "here/user", "Title of user"],
      ["second", "here/user", "Title of user"],
      ["orphan", "here/gone", "Title of orphan"],
      ["loop-a", "here/loop-b", "Title of loop-b"],
      ["linked-child", "laptop/job", "Laptop job"],
      ["old-peer", "laptop/parent", "Laptop parent"],
    ] as const) {
      const root = yield* rootThreadOf(find(name)!, here, (next) => Effect.succeed(find(next)));
      assert.deepEqual(
        ProviderAdapter.runtimePolicyEnvironment({ rootThread: policyRootThread(root) }),
        { T3CODE_ROOT_THREAD_ID: id, T3CODE_ROOT_THREAD_TITLE: title },
      );
    }
  }),
);

it("keeps the policy equal when the root is renamed or a task starts, and the title on one short line", () => {
  const root = { environmentId: here, threadId: ThreadId.make("user"), title: "Before" };
  const renamed = { ...root, title: `a\n\tb\0${"😀".repeat(300)}` };
  const policy = { rootThread: policyRootThread(renamed, "task-7") };
  // Sessions restart or reload their thread when this text changes.
  assert.equal(JSON.stringify(policy), JSON.stringify({ rootThread: policyRootThread(root) }));
  const environment = ProviderAdapter.runtimePolicyEnvironment(policy);
  assert.equal(environment.T3CODE_ROOT_THREAD_TITLE, `a b ${"😀".repeat(196)}`);
  assert.equal(environment.T3CODE_SCHEDULED_TASK_ID, "task-7");
});
