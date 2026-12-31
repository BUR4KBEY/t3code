import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { buildSelectOptionDescriptor } from "@t3tools/provider-core/server/snapshotProbe";
import {
  DEFAULT_HUB_ACCOUNT,
  getModelSelectionStringOptionValue,
  HUB_ACCOUNT_OPTION_ID,
  hubAliasedModel,
} from "@t3tools/shared/model";
import { hubRoutes } from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";

import { parseModelSlug } from "./launch.ts";
import { field, str } from "./rpc.ts";

/** The command of T3's extension that sets the account. Kept out of T3's menus. */
export const OMP_ACCOUNT_COMMAND = "t3-account";

/** omp's providers that a hub can serve, with the driver of the accounts that serve them. */
const HUB_DRIVERS: Readonly<Record<string, ProviderDriverKind>> = {
  anthropic: ProviderDriverKind.make("claudeAgent"),
  openai: ProviderDriverKind.make("codex"),
};
const VENDOR_URL = /^https:\/\/api\.(?:anthropic|openai)\.com(?:[:/]|$)/i;

const accountDescriptor = (
  accounts: ReadonlyArray<{ readonly value: string; readonly label: string }>,
) => ({
  ...buildSelectOptionDescriptor({
    id: HUB_ACCOUNT_OPTION_ID,
    label: "Account",
    options: [{ value: DEFAULT_HUB_ACCOUNT, label: "Default" }, ...accounts],
  }),
  // Not `isDefault`, for which clients add a second "Default" beside the label.
  currentValue: DEFAULT_HUB_ACCOUNT,
});

/**
 * The account option of a model omp reaches through a proxy, still without accounts. The vendor's
 * own API must never get an account's name.
 */
export function hubAccountDescriptors(model: unknown) {
  const baseUrl = str(model, "baseUrl");
  return Object.hasOwn(HUB_DRIVERS, str(model, "provider") ?? "") &&
    baseUrl !== undefined &&
    !VENDOR_URL.test(baseUrl)
    ? [accountDescriptor([])]
    : [];
}

/** Fills in the accounts that serve each model, and drops the option where there is no choice. */
export function offerHubAccounts(
  provider: ServerProvider,
  hubs: ReadonlyArray<UsageLimitSourceSnapshot>,
): ServerProvider {
  const accounts = hubs.flatMap((hub) => hub.accounts);
  return {
    ...provider,
    models: provider.models.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors;
      if (!descriptors?.some(({ id }) => id === HUB_ACCOUNT_OPTION_ID)) return model;
      // "OMP default" names no provider, so it gets no accounts.
      const target = parseModelSlug(model.slug);
      const driver = target && HUB_DRIVERS[target.provider];
      const aliased = hubAliasedModel(model.slug);
      const serving = aliased
        ? accounts.filter(
            (account) =>
              account.driver === HUB_DRIVERS.openai && account.models?.includes(aliased) !== false,
          )
        : driver
          ? accounts.filter(
              (account) =>
                account.driver === driver && hubRoutes(hubs, driver, target.modelId)(account),
            )
          : [];
      return {
        ...model,
        capabilities: {
          ...model.capabilities,
          optionDescriptors: descriptors.flatMap((descriptor): Array<ProviderOptionDescriptor> =>
            descriptor.id !== HUB_ACCOUNT_OPTION_ID
              ? [descriptor]
              : serving.length < 2
                ? []
                : [
                    accountDescriptor(
                      serving.map(({ id, email, plan }) => ({
                        value: id,
                        // One login can hold several plans.
                        label: `${email ?? id.replace(/\.json$/i, "")}${plan ? ` (${plan})` : ""}`,
                      })),
                    ),
                  ],
          ),
        },
      };
    }),
  };
}

const OmpAccount = Schema.Struct({ provider: Schema.String, account: Schema.String });
export type OmpAccount = typeof OmpAccount.Type;

/** The account the thread picked for its model's provider. Undefined leaves the choice to the hub. */
export function selectedAccount(selection: ModelSelection): OmpAccount | undefined {
  const account = getModelSelectionStringOptionValue(selection, HUB_ACCOUNT_OPTION_ID);
  const provider = parseModelSlug(selection.model)?.provider;
  return account !== undefined &&
    account !== DEFAULT_HUB_ACCOUNT &&
    provider !== undefined &&
    Object.hasOwn(HUB_DRIVERS, provider)
    ? { provider, account }
    : undefined;
}

const encodeAccount = Schema.encodeSync(Schema.fromJsonString(Schema.NullOr(OmpAccount)));
export const accountPrompt = (account: OmpAccount | undefined) =>
  `/${OMP_ACCOUNT_COMMAND} ${encodeAccount(account ?? null)}`;
/** Makes requests that wait out a limit go again, now with the thread's new account or model. */
export const RESEND_PROMPT = `/${OMP_ACCOUNT_COMMAND} resend`;

export const hasAccountCommand = (data: unknown) => {
  const commands = field(data, "commands");
  return (
    Array.isArray(commands) && commands.some((item) => str(item, "name") === OMP_ACCOUNT_COMMAND)
  );
};

/**
 * Part of T3's extension: the header by which Prox routes to one account. omp reads it from the
 * environment at every request; as a literal, an id that starts with `!` would run as a command.
 * Running subagents keep the header, so blank stands for the default: omp sends an unset one's name.
 */
export const ACCOUNT_SOURCE = `
// omp runs this extension again for every subagent and first drops all that it registered, which
// would leave the subagents after the first one without the account.
let pinned;

function addAccountCommand(pi) {
  if (pinned) pi.registerProvider(pinned.provider, pinned.config);
  pi.registerCommand(${JSON.stringify(OMP_ACCOUNT_COMMAND)}, {
    description: "Used by T3 Code to choose an account",
    handler: async (args) => {
      if (args === "resend") {
        for (const { session } of pi.pi.AgentRegistry?.global().list() ?? []) {
          const request = session?.requests?.live;
          // Only between two attempts: a reply that has begun must not be cut off.
          if (request?.attemptStartedAt > Date.now()) request.restart();
        }
        return;
      }
      const next = JSON.parse(args);
      const variable = next && "T3_OMP_ACCOUNT_" + next.provider.toUpperCase();
      if (next) process.env[variable] = next.account;
      if (pinned?.provider === next?.provider) return;
      if (pinned) {
        process.env[pinned.config.headers["X-Prox-Account"]] = " ";
        pi.unregisterProvider(pinned.provider);
      }
      pinned = next && {
        provider: next.provider,
        config: { headers: { "X-Prox-Account": variable } },
      };
      if (pinned) pi.registerProvider(pinned.provider, pinned.config);
    },
  });
}
`;
