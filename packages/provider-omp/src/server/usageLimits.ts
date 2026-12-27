import { ForwardCompatibleArray, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import type { OmpSettings } from "../settings.ts";

const USAGE_TIMEOUT_MS = 30_000;
const MINUTE_MS = 60_000;
const DAY_MINS = 24 * 60;

const Limit = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  scope: Schema.Struct({
    modelId: Schema.optionalKey(Schema.String),
    tier: Schema.optionalKey(Schema.String),
    shared: Schema.optionalKey(Schema.Boolean),
    sharedGroup: Schema.optionalKey(Schema.String),
  }),
  window: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      durationMs: Schema.optionalKey(Schema.Finite),
      resetsAt: Schema.optionalKey(Schema.Finite),
    }),
  ),
  amount: Schema.Struct({
    unit: Schema.String,
    used: Schema.optionalKey(Schema.Finite),
    limit: Schema.optionalKey(Schema.Finite),
    usedFraction: Schema.optionalKey(Schema.Finite),
    remainingFraction: Schema.optionalKey(Schema.Finite),
  }),
  status: Schema.optionalKey(Schema.String),
});
type Limit = typeof Limit.Type;

const Report = Schema.Struct({
  provider: TrimmedNonEmptyString,
  limits: ForwardCompatibleArray(Limit),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
type Report = typeof Report.Type;

/** What T3 reads of `omp usage --json`. */
const decodeOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      reports: ForwardCompatibleArray(Report),
      accountsWithoutUsage: ForwardCompatibleArray(
        Schema.Struct({
          provider: TrimmedNonEmptyString,
          type: Schema.String,
          /** The provider refused this sign-in, so only a new one brings its usage back. */
          usageAuthRejected: Schema.optionalKey(Schema.Finite),
        }),
      ),
      /** Sign-ins omp turned off because they could no longer be renewed. */
      disabledCredentials: ForwardCompatibleArray(
        Schema.Struct({ provider: TrimmedNonEmptyString }),
      ),
    }),
  ),
);

/** omp's `resolveUsedFraction`, as a percentage. A balance without a limit has none. */
function usedPercent({ amount, status }: Limit): number | undefined {
  if (status === "exhausted") return 100;
  const { limit, remainingFraction, unit, used, usedFraction } = amount;
  if (usedFraction !== undefined) return clampPercent(usedFraction * 100);
  if (used !== undefined && limit !== undefined && limit > 0) {
    return clampPercent((used / limit) * 100);
  }
  if (unit === "percent" && used !== undefined) return clampPercent(used);
  return remainingFraction === undefined ? undefined : clampPercent((1 - remainingFraction) * 100);
}

function windowKind(window: Limit["window"]): ServerProviderUsageWindow["kind"] {
  if (window?.durationMs !== undefined) {
    const days = window.durationMs / MINUTE_MS / DAY_MINS;
    return days >= 28 ? "monthly" : days >= 7 ? "weekly" : "session";
  }
  const name = `${window?.id} ${window?.label}`;
  if (/month/i.test(name)) return "monthly";
  return /week/i.test(name) ? "weekly" : "other";
}

const token = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** The models a limit is for, or undefined for a limit on the whole account. */
function scopedModels(
  { scope }: Limit,
  provider: string,
  hasAccountWide: boolean,
  models: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined {
  if (isAccountWide(scope) || (!hasAccountWide && scope.modelId === undefined)) return undefined;
  const names = [scope.tier, scope.modelId].flatMap((name) => (name ? [token(name)] : []));
  return models.filter(
    (slug) =>
      slug.startsWith(`${provider}/`) &&
      names.some((name) => token(slug.slice(provider.length + 1)).includes(name)),
  );
}

/** omp's own rule. A provider that marks no limit like this has only limits on the whole account. */
const isAccountWide = (scope: Limit["scope"]) =>
  scope.shared === true && scope.sharedGroup === undefined && scope.modelId === undefined;

/** What tells a provider's accounts apart. omp has already masked it. */
function accountNames(reports: ReadonlyArray<Report>): ReadonlyArray<string | undefined> {
  if (reports.length === 1) return [undefined];
  const text = (report: Report, keys: ReadonlyArray<string>) =>
    keys
      .map((key) => report.metadata?.[key])
      .find((value): value is string => typeof value === "string" && value.trim() !== "");
  const names = reports.map((report) => text(report, ["email", "accountId", "projectId"]));
  return names.map((name, index) => {
    if (name !== undefined && names.indexOf(name) === names.lastIndexOf(name)) return name;
    // One login can hold several subscriptions, each in its own organization.
    return [name, text(reports[index]!, ["orgName", "orgId"]), `account ${index + 1}`]
      .filter(Boolean)
      .join(" ");
  });
}

interface AccountWindow {
  readonly limitId: string;
  readonly window: ServerProviderUsageWindow;
}

function accountWindows(
  { limits, provider }: Report,
  account: string | undefined,
  models: ReadonlyArray<string>,
): ReadonlyArray<AccountWindow> {
  const hasAccountWide = limits.some(({ scope }) => isAccountWide(scope));
  const owner = account === undefined ? provider : `${provider} ${account}`;
  return limits.flatMap((limit) => {
    const percent = usedPercent(limit);
    if (percent === undefined) return [];
    const { label, status, window } = limit;
    const modelIds = scopedModels(limit, provider, hasAccountWide, models);
    const resetsAt =
      window?.resetsAt === undefined
        ? undefined
        : Option.getOrUndefined(DateTime.make(window.resetsAt));
    // "Claude 7 Day (Opus)" becomes "7 Day (Opus)": the provider follows, and lists cut long names off.
    const windowAt =
      window === undefined ? 0 : label.toLowerCase().indexOf(window.label.toLowerCase());
    const title = windowAt < 0 ? `${label} · ${window?.label}` : label.slice(windowAt);
    return [
      {
        limitId: limit.id,
        window: {
          id: `${owner} ${limit.id}`,
          kind: windowKind(window),
          label: `${account === undefined ? "" : `${account} `}${title} · ${provider}`,
          providerIds: [provider],
          ...(modelIds === undefined ? {} : { modelIds }),
          usedPercent: percent,
          // omp reports a used-up limit that credits or extra usage still cover as a warning.
          ...(percent >= 100 && (status === "ok" || status === "warning")
            ? { overageAllowed: true }
            : {}),
          ...(resetsAt === undefined ? {} : { resetsAt: DateTime.formatIso(resetsAt) }),
          ...(window?.durationMs === undefined || window.durationMs < 0
            ? {}
            : { windowDurationMins: Math.round(window.durationMs / MINUTE_MS) }),
        },
      },
    ];
  });
}

/**
 * omp moves on to another account of the same provider, so a used-up account stops nothing while
 * another can serve. Its windows then name no model, which keeps their bars but blocks no thread.
 */
function withoutServedLimits(
  accounts: ReadonlyArray<ReadonlyArray<AccountWindow>>,
  hasUnreadAccount: boolean,
  now: number,
): ReadonlyArray<ServerProviderUsageWindow> {
  const isSpent = ({ overageAllowed, resetsAt, usedPercent }: ServerProviderUsageWindow) =>
    usedPercent >= 100 &&
    overageAllowed !== true &&
    (resetsAt === undefined || Date.parse(resetsAt) > now);
  const canServe = (limitId: string) =>
    hasUnreadAccount ||
    accounts.some(
      (account) =>
        !account.some(
          (other) =>
            isSpent(other.window) &&
            (other.window.modelIds === undefined || other.limitId === limitId),
        ),
    );
  return accounts.flatMap((account) =>
    account.map(({ limitId, window }) =>
      isSpent(window) && canServe(limitId) ? { ...window, modelIds: [] } : window,
    ),
  );
}

/** Reads `omp usage --json`. `models` are the instance's `provider/model` slugs. */
export function parseOmpUsageLimits(
  stdout: string,
  checkedAt: string,
  models: ReadonlyArray<string>,
): ServerProviderUsageLimits {
  const output = Option.getOrUndefined(decodeOutput(stdout));
  if (output === undefined) return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  const { accountsWithoutUsage, disabledCredentials, reports } = output;
  const windows = [...Map.groupBy(reports, ({ provider }) => provider)].flatMap(
    ([provider, accounts]) => {
      const names = accountNames(accounts);
      return withoutServedLimits(
        accounts.map((report, index) => accountWindows(report, names[index], models)),
        accountsWithoutUsage.some(
          (account) => account.provider === provider && account.usageAuthRejected === undefined,
        ),
        Date.parse(checkedAt),
      );
    },
  );
  if (windows.length > 0) return makeUsageLimits({ checkedAt, windows });
  const expired = new Set(
    [
      ...disabledCredentials,
      ...accountsWithoutUsage.filter(({ usageAuthRejected }) => usageAuthRejected !== undefined),
    ].map(({ provider }) => provider),
  );
  // Not `probeFailed`, which would keep showing the last limits of a login that no longer works.
  if (expired.size > 0) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: `The sign-in to ${[...expired].join(", ")} expired. Sign in again to see its limits.`,
    });
  }
  return makeUnavailableUsageLimits({
    checkedAt,
    // An API key has no subscription, but a login that reports nothing could not be read.
    reason: accountsWithoutUsage.some(({ type }) => type === "oauth")
      ? "probeFailed"
      : "unsupported",
  });
}

/** `--profile` picks omp's folder, and so its accounts. */
function profileArgs(launchArgs: string): ReadonlyArray<string> {
  const args = tokenizeCliArgs(launchArgs);
  const index = args.findIndex((arg) => arg === "--profile" || arg.startsWith("--profile="));
  if (index < 0) return [];
  return args.slice(index, args[index] === "--profile" ? index + 2 : index + 1);
}

/** Asks omp for its accounts' limits, without a session and without running the user's extensions. */
export const readOmpUsageLimits = Effect.fn("OmpUsageLimits.read")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
  models: ReadonlyArray<string>,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const binaryPath = settings.binaryPath || "omp";
  const env = providerProbeEnvironment(environment);
  const result = yield* resolveSpawnCommand(
    binaryPath,
    // Redacted: the labels show in plain text, and T3 needs no address to tell accounts apart.
    [...profileArgs(settings.launchArgs), "usage", "--json", "--redact", "--no-extensions"],
    { env },
  ).pipe(
    Effect.flatMap((command) =>
      spawnAndCollect(
        binaryPath,
        ChildProcess.make(command.command, command.args, { cwd, env, shell: command.shell }),
      ),
    ),
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("omp", USAGE_TIMEOUT_MS, environment)),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(result) || result.value.code !== 0) {
    yield* Effect.logWarning("oh-my-pi usage limits could not be read.", {
      exitCode: Option.isNone(result) ? null : result.value.code,
    });
    return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }
  return parseOmpUsageLimits(result.value.stdout, checkedAt, models);
});
