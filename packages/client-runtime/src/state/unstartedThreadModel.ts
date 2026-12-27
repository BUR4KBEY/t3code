import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";

import type { EnvironmentThreadShell } from "./models.ts";
import { isProviderCheckPending } from "./providerInstanceDisplay.ts";

/** The same model on the instance that took over from the selection's own, when one did. */
export function onCurrentInstance(
  selection: ModelSelection,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "supersededBy">>,
): ModelSelection {
  const instanceId = providers.find(
    (entry) => entry.instanceId === selection.instanceId,
  )?.supersededBy;
  return instanceId === undefined ? selection : { ...selection, instanceId };
}

/**
 * The model a thread goes on with. An unstarted thread's is only a seed, such as the Codex default
 * of the thread the server makes at startup. A seed whose provider instance is removed, disabled, or
 * known not to be installed (not one still being checked) gives way to the client's default for a
 * new thread.
 */
export function resolveUnstartedThreadModelSelection(
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "latestRun" | "itemCount" | "runtime">,
  providers: ReadonlyArray<ServerProvider>,
  resolveDefault: () => ModelSelection | null,
): ModelSelection {
  const selection = onCurrentInstance(thread.modelSelection, providers);
  if (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime) return selection;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const unusable =
    provider === undefined
      ? providers.length > 0
      : !provider.enabled ||
        provider.status === "disabled" ||
        (!provider.installed && !isProviderCheckPending(provider));
  return (unusable ? resolveDefault() : null) ?? selection;
}
