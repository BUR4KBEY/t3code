import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
  UsageLimitsReport,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageThresholdPauseSettings } from "@t3tools/contracts/settings";
import { collectDriverUsageLimits, limitsNotice } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { hubAccountKey, runUsagePauseScript, scriptUsage } from "./usagePauseScript.ts";

/** Floor between hub re-reads a script asks for; the usage endpoint answers 429 when hit often. */
const HUB_READ_FLOOR_MS = 75_000;

/** The models a limit is for; one that names none is for every model of its agent. */
type LimitScope = Pick<ServerProviderUsageWindow, "providerIds" | "modelIds">;

export interface UsageReading extends LimitScope {
  readonly key: string;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly remainingPercent: number;
  readonly resetsAt: string | null;
}

/**
 * The windows that pool together. Codex window ids name slots, so its accounts pool by kind, as the
 * Usage page does. An agent with several model providers lists each account's windows under their own
 * ids, so there equal scope and length mark the same allowance.
 */
function poolKey(driver: ProviderDriverKind, window: ServerProviderUsageWindow): string {
  const { id, kind, modelIds, providerIds, windowDurationMins } = window;
  if (driver === "codex") return `${driver}:${kind}:`;
  return providerIds?.length && modelIds?.length !== 0 && windowDurationMins !== undefined
    ? JSON.stringify([driver, kind, providerIds, modelIds, windowDurationMins])
    : `${driver}:${kind}:${id}`;
}

/** One reading per account window, or per pooled window of a provider's accounts. */
export function usageReadings(
  settings: UsageThresholdPauseSettings,
  reports: ReadonlyArray<UsageLimitsReport>,
): ReadonlyArray<UsageReading> {
  const members = new Map<string, Array<UsageReading>>();
  for (const account of reports.flatMap((report) => report.accounts)) {
    if (settings.drivers.length > 0 && !settings.drivers.includes(account.driver)) continue;
    if (settings.accountIds.length > 0 && !settings.accountIds.includes(account.id)) continue;
    if (limitsNotice(account.limits) !== null) continue;
    for (const window of account.limits.windows) {
      if (!settings.windowKinds.includes(window.kind)) continue;
      const reading = {
        driver: account.driver,
        label: window.label,
        remainingPercent: 100 - Math.max(0, Math.min(100, window.usedPercent)),
        resetsAt: window.resetsAt ?? null,
        ...(window.providerIds === undefined ? {} : { providerIds: window.providerIds }),
        ...(window.modelIds === undefined ? {} : { modelIds: window.modelIds }),
      };
      const key =
        settings.aggregation === "perAccount"
          ? `${account.id}:${window.id}`
          : poolKey(account.driver, window);
      members.set(key, [...(members.get(key) ?? []), { key, ...reading }]);
    }
  }
  return [...members].map(([key, group]) => ({
    ...group[0]!,
    key,
    remainingPercent: group.reduce((sum, m) => sum + m.remainingPercent, 0) / group.length,
    // The pool regains capacity at its first member's reset.
    resetsAt: group.reduce<string | null>(
      (at, m) =>
        at === null || (m.resetsAt !== null && Date.parse(m.resetsAt) < Date.parse(at))
          ? m.resetsAt
          : at,
      null,
    ),
  }));
}

/**
 * Readings that fell to the threshold since they were last seen above it. A window first seen
 * below it, as after a restart or enabling the setting, never fires, so work the user starts
 * below the threshold keeps running.
 */
export function thresholdCrossings(
  readings: ReadonlyArray<UsageReading>,
  remainingPercent: number,
  armed: Map<string, boolean>,
): ReadonlyArray<UsageReading> {
  const crossed: Array<UsageReading> = [];
  for (const reading of readings) {
    const below = reading.remainingPercent <= remainingPercent;
    if (below && armed.get(reading.key) === true) crossed.push(reading);
    armed.set(reading.key, !below);
  }
  return crossed;
}

type StoppingCrossing = UsageReading & { readonly resumeAt: string | null };

/** Continue after the latest reset among the crossed windows, or never if one is unknown. */
function mergeCrossings(crossings: ReadonlyArray<UsageReading>): StoppingCrossing | undefined {
  let merged: StoppingCrossing | undefined;
  for (const crossing of crossings) {
    const resumeAt =
      merged === undefined
        ? crossing.resetsAt
        : merged.resumeAt === null || crossing.resetsAt === null
          ? null
          : Date.parse(merged.resumeAt) >= Date.parse(crossing.resetsAt)
            ? merged.resumeAt
            : crossing.resetsAt;
    const lowest =
      merged === undefined || crossing.remainingPercent < merged.remainingPercent
        ? crossing
        : merged;
    merged = { ...lowest, resumeAt };
  }
  return merged;
}

const MODEL_VENDOR_DRIVERS: Readonly<Record<string, ProviderDriverKind>> = {
  anthropic: ProviderDriverKind.make("claudeAgent"),
  openai: ProviderDriverKind.make("codex"),
};

/** The `vendor` of a "vendor/model" id. */
function modelVendor(model: string | null): string | undefined {
  const parts = model?.split("/", 2);
  return parts?.length === 2 ? parts[0] : undefined;
}

/** Whether a limit names this model or its vendor. */
function limitNames({ modelIds, providerIds }: LimitScope, model: string | null): boolean {
  if (modelIds?.length) return model !== null && modelIds.includes(model);
  const vendor = modelVendor(model);
  return vendor !== undefined && providerIds?.includes(vendor) === true;
}

const limitCovers = (scope: LimitScope, model: string | null): boolean =>
  (!scope.modelIds?.length && !scope.providerIds?.length) || limitNames(scope, model);

/**
 * The crossing that stops a run. An agent that reports no limit for the model's vendor, such as an
 * ACP agent, falls back to that vendor's own subscription limits.
 */
export function crossingForRun(
  crossings: ReadonlyArray<UsageReading>,
  provider: Pick<ServerProvider, "driver" | "usageLimits"> | undefined,
  model: string | null,
): StoppingCrossing | undefined {
  const own = mergeCrossings(
    crossings.filter(
      (crossing) => crossing.driver === provider?.driver && limitCovers(crossing, model),
    ),
  );
  if (own || provider?.usageLimits?.windows.some((window) => limitNames(window, model))) return own;
  const vendorDriver = MODEL_VENDOR_DRIVERS[modelVendor(model) ?? ""];
  return vendorDriver === undefined
    ? undefined
    : mergeCrossings(crossings.filter((crossing) => crossing.driver === vendorDriver));
}

/** The reset of the run's tightest window, which is what most likely made the script stop. */
function defaultResumeAt(
  reports: ReadonlyArray<UsageLimitsReport>,
  driver: ProviderDriverKind | undefined,
  model: string | null,
): string | null {
  let tightest: ServerProviderUsageWindow | undefined;
  for (const account of reports.flatMap((report) => report.accounts)) {
    if (account.driver !== driver || limitsNotice(account.limits) !== null) continue;
    for (const window of account.limits.windows) {
      if (!limitCovers(window, model)) continue;
      if (tightest === undefined || window.usedPercent > tightest.usedPercent) tightest = window;
    }
  }
  return tightest?.resetsAt ?? null;
}

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const hubs = yield* UsageLimitSources.UsageLimitSources;
  const armed = new Map<string, boolean>();
  let script = { source: "", stateJson: "{}", lastError: null as string | null };
  let lastHubReadMs = -Infinity;
  // Requested account=priority → when last tried, so a failing PATCH is not retried every tick.
  const priorityAttempts = new Map<string, number>();
  const warnedAccounts = new Set<string>();
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
      event.type === "thread.metadata-updated" ? due.invalidate : Effect.void,
    ),
  );

  const dispatchLogged = (label: string, command: Parameters<typeof threads.dispatch>[0]) =>
    threads.dispatch(command).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning(`orchestration-v2.usage-threshold.${label}-failed`, {
          commandId: command.commandId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

  const stopRun = Effect.fn("UsageThresholdPauseWorker.stopRun")(function* (
    run: { readonly threadId: ThreadId; readonly runId: RunId },
    resumeAt: string | null,
    reason: string,
  ) {
    // Recorded first, so a stop that lands without its record never strands the thread.
    yield* dispatchLogged("pause", {
      type: "thread.metadata.update",
      commandId: CommandId.make(`usage-threshold-pause:${run.runId}`),
      threadId: run.threadId,
      usagePause: { runId: run.runId, resumeAt },
    });
    yield* dispatchLogged("stop", {
      type: "thread.stop",
      commandId: CommandId.make(`usage-threshold-stop:${run.runId}`),
      threadId: run.threadId,
      reason,
      // Every live run is listed, delegated children included, so each gets its own record.
      stopDelegatedTasks: false,
    });
  });

  const stopCrossed = Effect.fn("UsageThresholdPauseWorker.stopCrossed")(function* (
    providers: ReadonlyArray<ServerProvider>,
    crossings: ReadonlyArray<UsageReading>,
    threshold: number,
  ) {
    const providerOf = new Map(providers.map((provider) => [provider.instanceId, provider]));
    for (const run of yield* projections.listLiveRuns()) {
      const crossing = crossingForRun(crossings, providerOf.get(run.providerInstanceId), run.model);
      if (crossing === undefined) continue;
      yield* stopRun(
        run,
        crossing.resumeAt,
        `Paused at ${Math.round(crossing.remainingPercent)}% ${crossing.label} usage left (threshold ${threshold}%). ${crossing.resumeAt === null ? "No reset time is known, so continue it yourself." : "Continues when the limit resets."}`,
      );
    }
  });

  const applyPriorities = Effect.fn("UsageThresholdPauseWorker.applyPriorities")(function* (
    requested: ReadonlyArray<{ readonly accountId: string; readonly priority: number }>,
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    nowMs: number,
  ) {
    for (const [key, at] of priorityAttempts) {
      if (nowMs - at >= HUB_READ_FLOOR_MS) priorityAttempts.delete(key);
    }
    const accounts = new Map(
      sources.flatMap((source) =>
        source.accounts.map((account) => [
          hubAccountKey(source.id, account.id),
          { sourceId: source.id, accountId: account.id, priority: account.priority ?? 0 },
        ]),
      ),
    );
    for (const { accountId, priority } of requested) {
      const target = accounts.get(accountId);
      if (target === undefined) {
        if (!warnedAccounts.has(accountId)) {
          warnedAccounts.add(accountId);
          yield* Effect.logWarning("orchestration-v2.usage-threshold.priority-unknown-account", {
            accountId,
          });
        }
        continue;
      }
      const attempt = `${accountId}=${priority}`;
      if (target.priority === priority || priorityAttempts.has(attempt)) continue;
      priorityAttempts.set(attempt, nowMs);
      yield* hubs.setPriority({ ...target, priority }).pipe(
        Effect.tap(() =>
          Effect.logInfo("orchestration-v2.usage-threshold.priority-set", { accountId, priority }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.usage-threshold.priority-failed", {
            accountId,
            cause,
          }),
        ),
      );
    }
  });

  const runScript = Effect.fn("UsageThresholdPauseWorker.runScript")(function* (
    source: string,
    providers: ReadonlyArray<ServerProvider>,
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    reports: ReadonlyArray<UsageLimitsReport>,
    nowMs: number,
  ) {
    if (script.source !== source) script = { source, stateJson: "{}", lastError: null };
    if (source.trim() === "") return;
    const usage = scriptUsage(reports, sources);
    const driverOf = new Map(providers.map((provider) => [provider.instanceId, provider.driver]));
    const liveRuns = yield* projections.listLiveRuns();
    const runs = liveRuns.map((run) => ({
      runId: run.runId,
      threadId: run.threadId,
      title: run.title,
      projectId: run.projectId,
      project: run.projectTitle,
      workspaceRoot: run.workspaceRoot,
      provider: driverOf.get(run.providerInstanceId) ?? null,
      providerInstanceId: run.providerInstanceId,
      model: run.model,
      delegated: run.parentThreadId !== null,
      parentThreadId: run.parentThreadId,
      startedAt: run.startedAt,
      runningMinutes: Math.max(0, (nowMs - Date.parse(run.startedAt)) / 60_000),
    }));
    const decided = yield* Effect.try({
      try: () => runUsagePauseScript(source, { usage, runs, nowMs }, script.stateJson),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(
      Effect.tapError((message) =>
        // Logged once per distinct failure: the script runs every tick.
        message === script.lastError
          ? Effect.void
          : Effect.logWarning("orchestration-v2.usage-threshold.script-failed", { message }),
      ),
      Effect.tapError((message) => Effect.sync(() => (script.lastError = message))),
      Effect.option,
    );
    if (decided._tag === "None") return;
    const { stateJson, stops, priorities, checkAgainInSeconds } = decided.value;
    script.stateJson = stateJson;
    script.lastError = null;
    const byRunId = new Map(liveRuns.map((run) => [run.runId as string, run]));
    for (const stop of stops) {
      const run = byRunId.get(stop.runId);
      if (run === undefined) continue;
      const resumeAt =
        stop.resumeAt === undefined
          ? defaultResumeAt(reports, driverOf.get(run.providerInstanceId), run.model)
          : stop.resumeAt;
      yield* stopRun(
        run,
        resumeAt,
        `${stop.message ?? "Paused by your usage pause script."} ${resumeAt === null ? "Continue it yourself." : "Continues automatically."}`,
      );
    }
    yield* applyPriorities(priorities, sources, nowMs);
    if (
      checkAgainInSeconds !== null &&
      nowMs - lastHubReadMs >= Math.max(HUB_READ_FLOOR_MS, checkAgainInSeconds * 1000)
    ) {
      lastHubReadMs = nowMs;
      yield* hubs.refresh;
    }
  });

  const resumeDue = Effect.fn("UsageThresholdPauseWorker.resumeDue")(function* (nowMs: number) {
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    let nextWakeMs = Infinity;
    for (const { threadId, usagePause } of yield* projections.listUsagePausedThreads()) {
      if (usagePause.resumeAt === null) continue;
      const resumeMs = Date.parse(usagePause.resumeAt);
      if (resumeMs > nowMs) {
        nextWakeMs = Math.min(nextWakeMs, resumeMs);
        continue;
      }
      const identity = `${threadId}:${usagePause.runId}`;
      // The orchestrator refuses it once anything ran after the stopped run, e.g. the user continued.
      const continued = yield* dispatchLogged("continue", {
        type: "message.dispatch",
        commandId: CommandId.make(`usage-threshold-continue:${identity}`),
        messageId: MessageId.make(`usage-threshold-continue:${identity}`),
        threadId,
        manualContinuationOfRunId: usagePause.runId,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "system",
        creationSource: "server",
      });
      if (continued) {
        yield* dispatchLogged("queue-resume", {
          type: "queue.resume",
          commandId: CommandId.make(`usage-threshold-queue:${identity}`),
          threadId,
        });
      }
      yield* dispatchLogged("clear", {
        type: "thread.metadata.update",
        commandId: CommandId.make(`usage-threshold-clear:${identity}`),
        threadId,
        usagePause: null,
      });
    }
    yield* due.record(readVersion, nextWakeMs, nowMs);
  });

  return Effect.fn("UsageThresholdPauseWorker.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const config = (yield* settings.getSettings).usageThresholdPause;
    if (!config.enabled) {
      armed.clear();
    } else {
      const providers = yield* registry.getProviders;
      const sources = yield* hubs.current;
      const drivers = new Set([
        ...providers.map((provider) => provider.driver),
        ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
      ]);
      const reports = [...drivers].flatMap(
        (driver) => collectDriverUsageLimits(driver, providers, sources, nowMs) ?? [],
      );
      if (config.mode === "script") {
        // Rules re-arm from scratch when switched back, as when the setting is turned on.
        armed.clear();
        yield* runScript(config.script, providers, sources, reports, nowMs);
      } else {
        const crossings = thresholdCrossings(
          usageReadings(config, reports),
          config.remainingPercent,
          armed,
        );
        if (crossings.length > 0) yield* stopCrossed(providers, crossings, config.remainingPercent);
      }
    }
    yield* resumeDue(nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-threshold-pause", sweep());
  }),
);
