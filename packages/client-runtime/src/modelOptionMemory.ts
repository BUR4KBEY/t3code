import { type ModelCapabilities, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_HUB_ACCOUNT,
  getModelSelectionStringOptionValue,
  HUB_ACCOUNT_OPTION_ID,
  hubAccountIds,
  keepHubAccount,
  withoutHubAccount,
} from "@t3tools/shared/model";
import * as Schema from "effect/Schema";

/** The options last set for each model, by provider instance and model slug. */
export const ModelOptionMemory = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Array(ProviderOptionSelection)),
);
export type ModelOptionMemory = typeof ModelOptionMemory.Type;

export function rememberModelOptions(
  memory: ModelOptionMemory,
  selection: ModelSelection,
): ModelOptionMemory {
  const { instanceId, model, options } = withoutHubAccount(selection);
  if (!options?.length) return memory;
  return { ...memory, [instanceId]: { ...memory[instanceId], [model]: options } };
}

export function withRememberedModelOptions<T extends ModelSelection>(
  memory: ModelOptionMemory,
  selection: T,
): T {
  const remembered = memory[selection.instanceId]?.[selection.model];
  return remembered === undefined ||
    JSON.stringify(remembered) === JSON.stringify(selection.options ?? [])
    ? selection
    : { ...selection, options: remembered };
}

/** The accounts each thread last used, newest first, by scoped thread key. */
export const ThreadAccountMemory = Schema.Record(Schema.String, Schema.Array(Schema.String));
export type ThreadAccountMemory = typeof ThreadAccountMemory.Type;

const REMEMBERED_THREADS = 200;

/**
 * Changes a thread's model or provider. The thread keeps its account where that serves the new
 * model, the default one included, and otherwise returns to the one it last used there. `to` can
 * carry the account saved on the thread, which counts only when neither applies.
 */
export function switchThreadModel<T extends ModelSelection>(input: {
  readonly memory: ThreadAccountMemory;
  readonly threadKey: string;
  readonly from: ModelSelection | null | undefined;
  readonly fromCapabilities: ModelCapabilities | null | undefined;
  readonly to: T;
  readonly toCapabilities: ModelCapabilities | null | undefined;
}): { readonly memory: ThreadAccountMemory; readonly selection: T } {
  const { [input.threadKey]: known = [], ...others } = input.memory;
  const current = getModelSelectionStringOptionValue(input.from, HUB_ACCOUNT_OPTION_ID);
  const replaced = hubAccountIds(input.fromCapabilities);
  const accounts = [
    ...(current && current !== DEFAULT_HUB_ACCOUNT ? [current] : []),
    ...known.filter((id) => id !== current && !replaced.includes(id)),
  ];
  const served = hubAccountIds(input.toCapabilities);
  const account = accounts.find((id) => served.includes(id));
  const sharesAccounts = replaced.some((id) => id !== DEFAULT_HUB_ACCOUNT && served.includes(id));
  const to = account !== undefined || sharesAccounts ? withoutHubAccount(input.to) : input.to;
  return {
    memory:
      accounts.join("\n") === known.join("\n")
        ? input.memory
        : accounts.length === 0
          ? others
          : Object.fromEntries(
              [...Object.entries(others), [input.threadKey, accounts] as const].slice(
                -REMEMBERED_THREADS,
              ),
            ),
    selection:
      account === undefined
        ? to
        : keepHubAccount(
            to,
            { ...to, options: [{ id: HUB_ACCOUNT_OPTION_ID, value: account }] },
            input.toCapabilities,
          ),
  };
}

/** Picking the thread's own model again without options keeps the ones stored on the thread. */
export function withStoredModelOptions(
  selection: ModelSelection,
  stored: ModelSelection,
): ModelSelection {
  return !selection.options?.length &&
    selection.instanceId === stored.instanceId &&
    selection.model === stored.model
    ? stored
    : selection;
}
