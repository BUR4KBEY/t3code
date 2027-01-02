import { REPOPASS_WS_METHODS } from "@t3tools/contracts/repopass";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

/** Which job a thread belongs to. Only the T3 server sees every thread on the way to the root. */
export const createRepopassRootThreadCommand = <R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) =>
  createEnvironmentRpcCommand(runtime, {
    label: "environment-data:repopass:root-thread",
    tag: REPOPASS_WS_METHODS.rootThread,
  });

/** The questions that wait, for the web version. The apps ask repopass themselves. */
export const createRepopassWaitingAtoms = <R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) =>
  createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:repopass:waiting",
    tag: REPOPASS_WS_METHODS.subscribeWaiting,
    idleTtlMs: 0,
  });
