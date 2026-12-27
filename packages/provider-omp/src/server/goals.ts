import type {
  OrchestrationV2GoalCommand,
  OrchestrationV2ProviderGoal,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { field, num, str } from "./rpc.ts";

const STATUSES: Readonly<Record<string, OrchestrationV2ProviderGoal["status"]>> = {
  active: "active",
  paused: "paused",
  "budget-limited": "budget_limited",
  complete: "complete",
};

/** omp's goal for T3's goal line. A dropped goal is none. */
export function readOmpGoal(goal: unknown): OrchestrationV2ProviderGoal | null {
  const status = STATUSES[str(goal, "status") ?? ""];
  const objective = str(goal, "objective")?.trim();
  if (!status || !objective) return null;
  const createdAt = num(goal, "createdAt");
  const tokenBudget = num(goal, "tokenBudget");
  return {
    objective,
    status,
    ...(createdAt === undefined
      ? {}
      : { startedAt: DateTime.formatIso(DateTime.makeUnsafe(createdAt)) }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    tokensUsed: num(goal, "tokensUsed") ?? 0,
    timeUsedSeconds: num(goal, "timeUsedSeconds") ?? 0,
  };
}

/** The goal in a `get_state` answer. */
export const goalOf = (state: unknown) => readOmpGoal(field(field(state, "goal"), "goal"));

/**
 * What omp gets for one of T3's `/goal` commands, and the `goal` request that must come first. T3
 * stops a goal's turn to send most of them, and a Stop pauses the goal, so omp would refuse some that
 * made sense when the user sent them. Where nothing is left to do, `/goal show` says how it stands.
 */
export function ompGoalPrompt(
  command: OrchestrationV2GoalCommand,
  goal: OrchestrationV2ProviderGoal | null,
): { readonly message: string; readonly first?: "drop" | "resume" } {
  const paused = goal?.status === "paused";
  switch (command.type) {
    case "clear":
      return { message: goal ? "/goal drop" : "/goal show" };
    case "pause":
      return { message: goal && !paused ? "/goal pause" : "/goal show" };
    case "resume":
      return { message: paused ? "/goal resume" : "/goal show" };
    case "show":
      return { message: "/goal show" };
    case "set": {
      const { objective } = command;
      // omp's own words, which T3 takes for an objective.
      if (/^(?:show|drop|budget(?:\s+\S+)?)$/iu.test(objective))
        return {
          message: `/goal ${objective}`,
          ...(paused && /^budget\s/iu.test(objective) ? { first: "resume" } : {}),
        };
      return {
        message: `/goal set ${objective.replace(/^set\s+/iu, "")}`,
        ...(paused ? { first: "drop" } : {}),
      };
    }
  }
}

/** Says in each run of a loop how it ends. omp only says when it starts and when it is over. */
export function runningLoopNotice(loop: unknown): string | undefined {
  if (str(loop, "state") !== "running") return undefined;
  const more = num(field(loop, "limit"), "remaining");
  if (more === 0) return "Loop running, last round.";
  return `Loop running${more === undefined ? "" : `, ${more} more to go`}. Press Stop or send /loop off to end it.`;
}

/** Warns that a loop will take the next message as the one to repeat. */
export function waitingLoopNotice(loop: unknown): string | undefined {
  switch (str(loop, "state")) {
    case "waiting":
      return "The loop repeats your next message. Send /loop off to end it.";
    case "paused":
      return "Loop paused. It goes on with your next message and repeats that. Send /loop off to end it.";
  }
  return undefined;
}
