import {
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import { EnvironmentId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  type LimitPoolWindow,
  usageWindowsForModel,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import type { ThreadOutline, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";

type Cost = NonNullable<ThreadTokenUsageSnapshot["cost"]>;

function formatAmount(amount: number, locale: string | undefined) {
  return amount.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    roundingMode: "floor",
  });
}

export function formatSessionCost({ amount, currency }: Cost, locale: string | undefined) {
  const value = formatAmount(amount, locale);
  return currency === "USD" ? `$${value}` : `${currency} ${value}`;
}

export function formatSessionCostRow(
  cost: Cost & { mainAmount: number },
  locale: string | undefined,
) {
  const main = formatSessionCost({ amount: cost.mainAmount, currency: cost.currency }, locale);
  return cost.subagentAmount ? `${main} (+${formatAmount(cost.subagentAmount, locale)})` : main;
}

export function resolveSessionCost(
  projection: ThreadOutline,
  descendants: readonly OrchestrationV2ThreadShell[],
  remote: ReadonlyArray<{
    runId: RunId | null;
    thread: OrchestrationV2ThreadShell;
    descendants: readonly OrchestrationV2ThreadShell[];
  }> = [],
) {
  const active = projection.providerThreads.find(
    (entry) => entry.id === projection.thread.activeProviderThreadId,
  );
  const cost = active?.contextUsage?.cost;
  if (!active || !cost) return null;
  const mainAmount = cost.amount - (cost.subagentAmount ?? 0);
  if (descendants.length === 0 && remote.length === 0) return { ...cost, mainAmount };

  // The detail window can omit older runs. For those children use the session start as a boundary.
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  const belongs = (runId: RunId | null, child: OrchestrationV2ThreadShell) => {
    const run = runId && runs.get(runId);
    return run
      ? run.status !== "rolled_back" && run.providerThreadId === active.id
      : !DateTime.isLessThan(child.createdAt, active.createdAt);
  };
  const launched = new Map<ThreadId, RunId | null>();
  for (const task of projection.subagents) {
    if (task.childThreadId && !launched.has(task.childThreadId)) {
      launched.set(task.childThreadId, task.runId);
    }
  }
  const excluded = new Set<ThreadId>();

  // descendantSubagentsAtom returns each child once, parent first, even after follow-up tasks.
  const spend = (child: OrchestrationV2ThreadShell) =>
    child.subagentCost?.currency === cost.currency && !isProviderNativeSubagentThread(child)
      ? child.subagentCost.amount
      : 0;
  let delegated = 0;
  for (const child of descendants) {
    const parent = child.lineage.parentThreadId;
    if (
      (parent === projection.thread.id && !belongs(launched.get(child.id) ?? null, child)) ||
      (parent !== null && excluded.has(parent))
    ) {
      excluded.add(child.id);
      continue;
    }
    delegated += spend(child);
  }
  for (const family of remote) {
    if (!belongs(family.runId, family.thread)) continue;
    delegated += spend(family.thread);
    for (const child of family.descendants) delegated += spend(child);
  }
  return {
    currency: cost.currency,
    amount: cost.amount + delegated,
    mainAmount,
    subagentAmount: (cost.subagentAmount ?? 0) + delegated,
  };
}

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

/** Reads the thread's rows, so call it through `useThreadStructureValue`. */
export const selectPromptCacheWindow = (structure: ThreadStructure | null) =>
  structure &&
  resolvePromptCacheWindow(
    structure,
    latestProviderTurnTokenUsage(
      keptProviderTurns(structure),
      structure,
      structure.providerThreads.find(
        (entry) => entry.id === structure.thread.activeProviderThreadId,
      ),
    ),
  );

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
    ? usageWindowsForModel(sortUsageWindows(provider.driver, fallbackOwn.windows), model)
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

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
