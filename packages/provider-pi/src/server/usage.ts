import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PiSettings } from "../settings.ts";
import { PI_ARGUMENTS_WITH_VALUES, resolvePiLaunchArgs } from "./mcpInjection.ts";

/** pi-ai's scripted provider for tests and demos: its usage is made up and never billed. */
export const PI_FAUX_PROVIDER = "faux";

const PiScanState = Schema.Struct({ sessionId: Schema.mutableKey(Schema.String) });
const Usage = Schema.Struct({
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  cacheRead: Schema.optional(Schema.Unknown),
  cacheWrite: Schema.optional(Schema.Unknown),
  cacheWrite1h: Schema.optional(Schema.Unknown),
  reasoning: Schema.optional(Schema.Unknown),
  cost: Schema.optional(Schema.Struct({ total: Schema.Unknown })),
});
const Identity = { id: Schema.NonEmptyString, timestamp: Schema.String };
const Model = { provider: Schema.NonEmptyString, model: Schema.NonEmptyString };
const Entry = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session"), id: Schema.NonEmptyString }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literal("message"),
    message: Schema.Union([
      Schema.Struct({
        ...Model,
        role: Schema.Literal("assistant"),
        responseModel: Schema.optional(Schema.NonEmptyString),
        usage: Usage,
      }),
      Schema.Struct({ role: Schema.Literal("toolResult"), usage: Usage }),
    ]),
  }),
  Schema.Struct({ ...Identity, ...Model, type: Schema.Literal("usage"), usage: Usage }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literals(["compaction", "branch_summary"]),
    usage: Usage,
  }),
]);
const decodeEntry = Schema.decodeUnknownOption(Entry);

function parseRecord(
  provider: "pi" | "omp",
  parsed: unknown,
  state: typeof PiScanState.Type,
): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  if (entry.type === "session") {
    state.sessionId = entry.id;
    return [];
  }
  const timestampMs = parseTimestampMs(entry.timestamp);
  if (timestampMs === null) return [];
  const source = entry.type === "message" ? entry.message : entry;
  // Only entries Pi attributes are skipped. Tool results and summaries name no model, and the last
  // one in the transcript is no proof: a resume on another model writes no model change.
  if ("provider" in source && source.provider === PI_FAUX_PROVIDER) return [];
  const usage = source.usage;
  // Auxiliary tool/summary records lack model attribution; match Pi's breakdown.
  const rateModel =
    "model" in source
      ? "responseModel" in source
        ? (source.responseModel ?? source.model)
        : source.model
      : undefined;
  const model = "provider" in source ? `${source.provider}/${rateModel}` : "Tools/summaries";
  const outputTokens = tokenCount(usage.output);
  const totals = {
    // Pi's input/cache counters are already disjoint.
    uncachedInputTokens: tokenCount(usage.input),
    cachedInputTokens: tokenCount(usage.cacheRead),
    cacheCreationTokens: tokenCount(usage.cacheWrite),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(usage.reasoning)),
  };
  const cacheCreation1hTokens = Math.min(
    totals.cacheCreationTokens,
    tokenCount(usage.cacheWrite1h),
  );
  const cost = usage.cost?.total;
  // Omitted Pi rates default to zero; use shared estimates without positive transcript cost.
  const reportedCostUsd =
    typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null;
  if (totalTokens(totals) === 0 && reportedCostUsd === null) return [];
  return [
    {
      provider,
      timestampMs,
      model,
      ...(rateModel === undefined ? {} : { rateModel }),
      sessionId: state.sessionId,
      totals,
      ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
      reportedCostUsd,
      speed: "standard",
      // Forks preserve IDs/timestamps; short random IDs need timestamp/model to avoid cross-session collisions.
      // The "pi" prefix also covers omp, so a session directory both readers resolve counts once.
      dedupeKey: JSON.stringify(["pi", entry.id, entry.timestamp, model]),
    },
  ];
}

function makePiFamilyUsageFormat(
  provider: "pi" | "omp",
): TranscriptUsageFormat<typeof PiScanState.Type> {
  return {
    selectFields: {
      type: true,
      id: true,
      timestamp: true,
      provider: true,
      model: true,
      usage: true,
      message: { role: true, provider: true, model: true, responseModel: true, usage: true },
    },
    usageMarkers: ['"usage"', '"session"'],
    parseLine: (line, state) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return [];
      }
      return parseRecord(provider, parsed, state);
    },
    parseProjected: (projected, state) => parseRecord(provider, projected, state),
    state: { initial: () => ({ sessionId: "" }), schema: PiScanState },
  };
}

export const piUsageFormat = makePiFamilyUsageFormat("pi");

export type PiUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const piUsageReader: ProviderUsageReader<PiSettings, PiUsageReaderEnv> = {
  kind: "transcripts",
  provider: "pi",
  format: piUsageFormat,
  // Pi model IDs are `<provider>/<rate model>`.
  rateModel: (model) => model.slice(model.indexOf("/") + 1),
  directories: Effect.fn("piUsageReader.directories")(function* ({ config, environment }) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const launchHome = piHome(environment, home, platform);
    const sessionDirArg = config === undefined ? undefined : piLaunchSessionDir(config.launchArgs);
    const launchDir =
      sessionDirArg === undefined ? undefined : expandHomePath(sessionDirArg, launchHome);
    // --session-dir moves only T3-launched sessions; terminal sessions stay in Pi's own directory.
    return [
      ...(launchDir !== undefined && path.isAbsolute(launchDir)
        ? [{ dir: path.resolve(launchDir) }]
        : []),
      { dir: yield* resolvePiSessionsDir(environment, launchHome) },
    ];
  }),
};

const OMP_PROFILE_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?$/;

/** The profile omp starts in. `--profile` wins, and a set but empty OMP_PROFILE hides PI_PROFILE. */
function ompProfile(args: readonly string[], environment: NodeJS.ProcessEnv): string | undefined {
  let profile = environment.OMP_PROFILE ?? environment.PI_PROFILE;
  // shortcut: a "--profile" given as another flag's value counts too, parse omp's flags if that occurs.
  for (const [index, arg] of args.entries()) {
    if (arg === "--profile") profile = args[index + 1];
    else if (arg.startsWith("--profile=")) profile = arg.slice("--profile=".length);
  }
  const name = profile?.trim();
  return name === "default" ? undefined : name || undefined;
}

/**
 * Where omp stores session JSONL files for launch arguments and an environment, matching omp's own
 * lookup. Undefined for a profile name omp refuses to start with.
 */
export const resolveOmpSessionsDir = Effect.fn("resolveOmpSessionsDir")(function* (
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  home: string,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (environment.PI_CODING_AGENT_SESSION_DIR) {
    return path.resolve(environment.PI_CODING_AGENT_SESSION_DIR);
  }
  const profile = ompProfile(args, environment);
  // An invalid name could also point outside the profiles folder.
  if (profile !== undefined && !OMP_PROFILE_NAME.test(profile)) return undefined;
  // omp ignores this one in a named profile.
  if (profile === undefined && environment.PI_CODING_AGENT_DIR) {
    return path.resolve(environment.PI_CODING_AGENT_DIR, "sessions");
  }
  const profilePath = profile === undefined ? "" : path.join("profiles", profile);
  if (environment.XDG_DATA_HOME && (platform === "linux" || platform === "darwin")) {
    const moved = path.resolve(environment.XDG_DATA_HOME, "omp", profilePath);
    const exists = yield* (yield* FileSystem.FileSystem)
      .exists(moved)
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) return path.join(moved, "sessions");
  }
  const root = path.join(home, environment.PI_CONFIG_DIR || ".omp");
  return path.resolve(root, profilePath, "agent", "sessions");
});

/** omp (oh-my-pi) writes Pi-compatible session JSONL under ~/.omp/agent, or its profile's folder. */
export const makeOmpUsageReader = <Config>(
  // Usage access is granted per instance, so only an instance that launches omp reads its files.
  // `undefined` means the instance runs something else.
  launchArgs: (config: Config | undefined) => readonly string[] | undefined,
): ProviderUsageReader<Config, PiUsageReaderEnv> => ({
  kind: "transcripts",
  provider: "omp",
  format: makePiFamilyUsageFormat("omp"),
  directories: Effect.fn("ompUsageReader.directories")(function* ({ config, environment }) {
    const args = launchArgs(config);
    if (args === undefined) return [];
    const home = piHome(environment, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
    const dir = yield* resolveOmpSessionsDir(args, environment, home);
    // Pi's overrides can point omp at Pi's directory, which Pi's reader already counts; a directory
    // listed by two providers also keeps the Usage page from answering from its saved scan.
    if (dir === undefined || dir === (yield* resolvePiSessionsDir(environment, home))) return [];
    return [{ dir }];
  }),
});

export function piLaunchSessionDir(launchArgs: string): string | undefined {
  const resolved = resolvePiLaunchArgs(launchArgs);
  if (!resolved.ok) return undefined;
  let sessionDir: string | undefined;
  for (let index = 0; index < resolved.args.length; index += 1) {
    const arg = resolved.args[index];
    if (arg === undefined || !PI_ARGUMENTS_WITH_VALUES.has(arg)) continue;
    index += 1;
    if (arg === "--session-dir") sessionDir = resolved.args[index] || undefined;
  }
  return sessionDir;
}

/** The home Pi resolves `~` against: the instance's HOME (USERPROFILE on Windows), else the host's. */
export function piHome(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
): string {
  return (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
}

const decodePiSessionDirSetting = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sessionDir: Schema.optional(Schema.String) })),
);

/** Where Pi stores session JSONL files for a provider environment, matching Pi's own lookup. */
export const resolvePiSessionsDir = Effect.fn("resolvePiSessionsDir")(function* (
  environment: NodeJS.ProcessEnv,
  home: string,
) {
  const path = yield* Path.Path;
  const sessionDir = environment.PI_CODING_AGENT_SESSION_DIR;
  if (sessionDir) return path.resolve(expandHomePath(sessionDir, home));
  const agentDirEnv = environment.PI_CODING_AGENT_DIR;
  const agentDir = path.resolve(
    agentDirEnv ? expandHomePath(agentDirEnv, home) : path.join(home, ".pi", "agent"),
  );
  const settings = yield* (yield* FileSystem.FileSystem)
    .readFileString(path.join(agentDir, "settings.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const configured = Option.getOrUndefined(decodePiSessionDirSetting(settings))?.sessionDir;
  // A relative global sessionDir follows each launch's cwd, so only an absolute one names one folder.
  const settingsDir = configured ? expandHomePath(configured, home) : undefined;
  if (settingsDir !== undefined && path.isAbsolute(settingsDir)) return path.resolve(settingsDir);
  return path.join(agentDir, "sessions");
});
