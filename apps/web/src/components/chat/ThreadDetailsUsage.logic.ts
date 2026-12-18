import {
  EnvironmentId,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";

export type PromptCacheWindow = {
  readonly expiresAt: number;
  readonly source: "provider" | "ttl" | "openai" | "anthropic";
};

export function resolvePromptCacheWindow(
  projection: ThreadStructure | null,
  liveUsage: OrchestrationV2ProviderTurnTokenUsage | null,
): PromptCacheWindow | null {
  if (!projection) return null;
  const activeId = projection.thread.activeProviderThreadId;
  const provider = projection.providerThreads.find((entry) => entry.id === activeId);
  if (!provider) return null;
  // A fork can inherit its parent's token count before this session makes a request.
  if (
    liveUsage &&
    !projection.providerTurns.some(
      (turn) => turn.providerThreadId === activeId && turn.tokenUsage === liveUsage,
    )
  )
    return null;
  if (liveUsage?.promptCacheExpiresAt || liveUsage?.promptCacheTtlMs) {
    const expiresAt = Date.parse(liveUsage.promptCacheExpiresAt ?? "");
    if (Number.isFinite(expiresAt)) return { expiresAt, source: "provider" };
    const updatedAt = Date.parse(liveUsage.updatedAt);
    if (liveUsage.promptCacheTtlMs && Number.isFinite(updatedAt)) {
      return { expiresAt: updatedAt + liveUsage.promptCacheTtlMs, source: "ttl" };
    }
  }
  const request = provider.contextUsage?.lastModelRequest;
  if (request?.promptCacheTtlMs) {
    return { expiresAt: request.startedAt + request.promptCacheTtlMs, source: "provider" };
  }
  if ((liveUsage?.inputTokens ?? provider.contextUsage?.usedTokens ?? 0) < 1024) return null;
  // A tool-only reply can have no visible reasoning or assistant text.
  if (request) return estimateCacheWindow(request.model, request.startedAt);

  // ACP has no cache clock. Use the start of model output, never the thread's metadata timestamp.
  const output = projection.visibleTurnItems.findLast(
    ({ item, visibility }) =>
      visibility === "local" &&
      item.providerThreadId === activeId &&
      item.parentItemId === null &&
      (item.type === "reasoning" ||
        (item.type === "assistant_message" && item.delivery !== "async") ||
        (item.type === "compaction" && item.status === "completed")),
  )?.item;
  if (!output?.startedAt || output.type === "compaction") return null;
  const run = projection.runs.findLast((entry) => entry.id === output.runId);
  if (!run || run.status === "rolled_back") return null;
  const turn = projection.providerTurns.findLast((entry) => entry.id === output.providerTurnId);
  return estimateCacheWindow(
    turn?.model ?? run.modelSelection.model,
    DateTime.toEpochMillis(output.startedAt),
  );
}

function estimateCacheWindow(model: string, startedAt: number): PromptCacheWindow | null {
  if (/^(?:anthropic\/)?claude-/i.test(model)) {
    return { expiresAt: startedAt + 5 * 60_000, source: "anthropic" };
  }
  // https://developers.openai.com/api/docs/guides/prompt-caching/#cache-lifetime
  if (!/^(?:openai\/)?gpt-(?:5\.[6-9]|6(?:\.\d+)?)(?:-|$)/i.test(model)) return null;
  return { expiresAt: startedAt + 30 * 60_000, source: "openai" };
}

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: LimitPoolWindow) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
