import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  UsageProviderKind,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { runsOmp } from "@t3tools/provider-acp-registry/settings";
import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitPool,
} from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isUsageProvider = Schema.is(UsageProviderKind);

/**
 * The Usage provider an agent counts under, or null when Usage has none for it. omp shares its
 * driver with every other ACP Registry agent, so only the instance's settings tell it apart.
 */
export function usageProviderKind(
  agent: { readonly driver: string; readonly instanceId?: ProviderInstanceId | undefined },
  settings: Pick<ServerSettings, "providerInstances"> | null,
): UsageProviderKind | null {
  if (agent.driver === "claudeAgent") return "claude";
  if (agent.driver !== "acpRegistry") return isUsageProvider(agent.driver) ? agent.driver : null;
  const config = agent.instanceId && settings?.providerInstances[agent.instanceId]?.config;
  return runsOmp(config) ? "omp" : null;
}

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

export function withoutUsageProviders<E extends { readonly summary: UsageSummary | null }>(
  environments: readonly E[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly E[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

export function toggleUsageProvider(
  hidden: ReadonlySet<UsageProviderKind>,
  provider: UsageProviderKind | null,
) {
  if (provider === null) return new Set(hidden.size === 0 ? UsageProviderKind.literals : []);
  const next = new Set(hidden);
  if (next.has(provider)) next.delete(provider);
  else next.add(provider);
  return next;
}

interface UsageLimitPresentation {
  readonly entry: { readonly target: { readonly label: string } };
  readonly serverConfig: Pick<ServerConfig, "providers" | "settings" | "usageLimitSources"> | null;
}
export type UsageLimitPresentations = ReadonlyMap<EnvironmentId, UsageLimitPresentation>;

function keepLimits(
  presentations: UsageLimitPresentations,
  keep: (provider: UsageProviderKind | null) => boolean,
): UsageLimitPresentations {
  const kept = new Map<EnvironmentId, UsageLimitPresentation>();
  for (const [environmentId, presentation] of presentations) {
    const config = presentation.serverConfig;
    kept.set(
      environmentId,
      config === null
        ? presentation
        : {
            ...presentation,
            serverConfig: {
              ...config,
              providers: config.providers.filter((provider) =>
                keep(usageProviderKind(provider, config.settings)),
              ),
              usageLimitSources: config.usageLimitSources?.flatMap((source) => {
                const accounts = source.accounts.filter((account) =>
                  keep(usageProviderKind(account, null)),
                );
                return accounts.length === 0 && source.accounts.length > 0
                  ? []
                  : [{ ...source, accounts }];
              }),
            },
          },
    );
  }
  return kept;
}

/** Limits without the hidden Usage providers. Agents Usage has no provider for always stay. */
export function withoutUsageProviderLimits(
  presentations: UsageLimitPresentations,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): UsageLimitPresentations {
  return hiddenProviders.size === 0
    ? presentations
    : keepLimits(presentations, (provider) => provider === null || !hiddenProviders.has(provider));
}

export interface UsageLimitPool extends LimitPool {
  readonly usageProvider: UsageProviderKind | null;
}

/** Limit pools per driver, with omp's accounts apart from those of other ACP Registry agents. */
export function collectUsageLimitPools(
  presentations: UsageLimitPresentations,
  now: number,
): readonly UsageLimitPool[] {
  // Split before accounts merge, but only if omp actually reports limits.
  let split = false;
  for (const { serverConfig: config } of presentations.values()) {
    if (
      config?.providers.some(
        (provider) =>
          provider.usageLimits && usageProviderKind(provider, config.settings) === "omp",
      )
    ) {
      split = true;
      break;
    }
  }
  const others = split ? keepLimits(presentations, (kind) => kind !== "omp") : presentations;
  const pools: UsageLimitPool[] = collectLimitPools(collectLimitAccounts(others), now).map(
    (pool) => ({ ...pool, usageProvider: usageProviderKind(pool, null) }),
  );
  if (split) {
    const omp = keepLimits(presentations, (kind) => kind === "omp");
    for (const pool of collectLimitPools(collectLimitAccounts(omp), now)) {
      pools.push({ ...pool, usageProvider: "omp" });
    }
  }
  return pools;
}

/** The server's reason a reset credit could not be used, or a generic line when it gave none. */
export function resetCreditFailureText(
  result: { readonly cause: Cause.Cause<unknown> },
  resolve: M = mSource,
): string {
  // Squashing an interrupt-only cause invents Effect's own "All fibers interrupted" text.
  const failed = Cause.hasFails(result.cause) || Cause.hasDies(result.cause);
  return (
    (failed ? errorDisplayMessage(squashAtomCommandFailure(result), resolve) : null) ??
    resolve(msg("Could not use the reset credit."))
  );
}

/** One key per environment selection; JSON keeps an id containing a comma whole. */
export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  const sorted = [...environmentIds].sort();
  return sorted.length === 0 ? "" : JSON.stringify(sorted);
}

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<
  EnvironmentId,
  { readonly done: Promise<unknown>; readonly automatic: boolean }
>();

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined && (automatic || !pending.automatic)) {
    return automatic ? undefined : ((await pending.done) as A);
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // oxlint-disable-next-line effecttsgo/global-date -- plain async function that throttles automatic refreshes against a wall-clock cooldown
  if (automatic && Date.now() < refreshAfter) return;
  // A manual refresh asks providers to read again, so it runs after an automatic one, not with it.
  const entry = {
    done: (pending?.done.catch(() => undefined) ?? Promise.resolve()).then(refresh),
    automatic,
  };
  limitsRefreshes.set(environmentId, entry);
  try {
    return await entry.done;
  } finally {
    if (limitsRefreshes.get(environmentId) === entry) limitsRefreshes.delete(environmentId);
    // oxlint-disable-next-line effecttsgo/global-date -- plain async function that stamps the next allowed automatic refresh
    limitsRefreshAfter.set(environmentId, Date.now() + 5 * 60_000);
  }
}

/**
 * Rescans the window in each environment after asking it for new rates. Reads of that window
 * wait for the rates, so a view mounted meanwhile neither asks early nor reuses a recent scan.
 */
export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "holdUsageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: {
    readonly presentationAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentPresentation, "connection"> | null>;
  };
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map((environmentId) => {
      const target = {
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      };
      return server.holdUsageSummary(registry, target, async (ready) => {
        const query = server.usageSummary(target);
        const presentation = presentations.presentationAtom(environmentId);
        const controller = new AbortController();
        const abortWhenDisconnected = () => {
          if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
        };
        const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
        abortWhenDisconnected();
        try {
          const ratesResult = await runAtomCommand(
            registry,
            server.refreshUsageRates,
            { environmentId, input: {} },
            { reportFailure: false, signal: controller.signal },
          );
          const sessionUnavailable =
            ratesResult._tag === "Failure" &&
            isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
          const forced = !sessionUnavailable && !controller.signal.aborted;
          // Restart a read mounted meanwhile while it still waits, so it never asks the server.
          registry.refresh(query);
          ready(forced);
          if (!forced) return;
          await executeAtomQuery(registry, query, {
            reportFailure: false,
            signal: controller.signal,
          });
        } finally {
          unsubscribe();
        }
      });
    }),
  );
}
