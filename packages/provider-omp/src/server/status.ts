import type { ModelCapabilities } from "@t3tools/contracts/model";
import type {
  ServerProviderModel,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import {
  buildBooleanOptionDescriptor,
  buildSelectOptionDescriptor,
  buildServerProvider,
  isCommandMissingCause,
  nonEmptyTrimmed,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import { hubAccountDescriptors, OMP_ACCOUNT_COMMAND } from "./account.ts";
import { type OmpLogins, readOmpLogins } from "./auth.ts";
import { OMP_PROVIDER } from "./capabilities.ts";
import { OMP_THINKING_LABELS, ompAccountArgs, ompToollessArgs } from "./launch.ts";
import { OMP_PLAN_COMMAND } from "./plan.ts";
import {
  field,
  makeOmpConnection,
  type OmpConnection,
  ompExitReason,
  OmpRpcError,
  str,
} from "./rpc.ts";

const OMP_PRESENTATION = {
  displayName: "oh-my-pi",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  reportsContextWindow: true,
} as const;

const VERSION_TIMEOUT_MS = 10_000;
const DISCOVERY_TIMEOUT_MS = 30_000;
const DISABLED_MESSAGE = "oh-my-pi is disabled in T3 Code settings.";
const SKILL_COMMAND_PREFIX = "skill:";
const NO_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

interface OmpModels {
  readonly models: ReadonlyArray<ServerProviderModel>;
  /** "OMP default" runs the active model, so it offers that model's options. */
  readonly defaultCapabilities: ModelCapabilities;
}

export interface OmpCommands {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/**
 * Whether Fast changes a model's requests. omp answers this only for the active model, and probing
 * each model with `set_model` would fill the user's recent models, so this follows omp's
 * `realizesPriorityServiceTier`. `applyOmpModel` still asks omp before it turns Fast on.
 */
function supportsFast(model: unknown): boolean {
  const provider = str(model, "provider");
  const api = str(model, "api");
  const family = str(field(model, "identity"), "class");
  const tiers = list(field(model, "serviceTiers"));
  const compat = field(model, "compat");
  if (provider === "stencil") return tiers.includes("priority");
  if (api === "devin-agent") {
    return field(model, "priorityLane") !== undefined || tiers.includes("priority");
  }
  if (api === "anthropic-messages") {
    return field(compat, "firstPartyProvider") === true && field(compat, "fastMode") !== true;
  }
  if (provider === "openrouter") return family === "openai" || family === "gemini";
  if (provider === "google" || provider === "google-vertex") return true;
  if (api === "openai-codex-responses" && tiers.length > 0) return tiers.includes("priority");
  if (provider === "openai" || provider === "openai-codex") return true;
  return (
    family === "openai" &&
    (api === "openai-completions" ||
      api === "openai-responses" ||
      api === "openai-codex-responses") &&
    provider !== "fireworks" &&
    provider !== "fireworks-nexus" &&
    provider !== "github-copilot"
  );
}

/**
 * Whether a model runs at omp's Slow for one session only: the `flex` tier. Slow on Claude is one
 * saved setting for all of the user's sessions, so T3 leaves that to `/slow`. omp has it for Vertex
 * too, but sends nothing for it there.
 */
function supportsSlow(model: unknown): boolean {
  const provider = str(model, "provider");
  const api = str(model, "api");
  return (
    provider !== "stencil" &&
    provider !== "google-vertex" &&
    api !== "anthropic-messages" &&
    api !== "devin-agent" &&
    (provider === "openai-codex" || supportsFast(model))
  );
}

function modelCapabilities(model: unknown, configuredLevel: string | undefined) {
  const thinking = field(model, "thinking");
  const efforts = field(model, "reasoning") === true ? list(field(thinking, "efforts")) : [];
  const canTurnOff =
    field(thinking, "requiresEffort") !== true || field(thinking, "suppressWhenOff") === true;
  const levels = ["auto", ...(canTurnOff ? ["off"] : []), ...efforts].filter(
    (level): level is string =>
      typeof level === "string" && Object.hasOwn(OMP_THINKING_LABELS, level),
  );
  const fast = supportsFast(model);
  return createModelCapabilities({
    optionDescriptors: [
      ...(efforts.length === 0
        ? []
        : [
            buildSelectOptionDescriptor({
              id: "thinking",
              label: "Thinking",
              options: levels.map((level) => ({
                value: level,
                label: OMP_THINKING_LABELS[level]!,
                isDefault: level === configuredLevel,
              })),
            }),
          ]),
      ...(supportsSlow(model)
        ? [
            buildSelectOptionDescriptor({
              id: "serviceTier",
              label: "Speed",
              options: [
                { value: "default", label: "Standard", isDefault: true },
                ...(fast ? [{ value: "fast", label: "Fast" }] : []),
                {
                  value: "slow",
                  label: "Slow",
                  description: "Costs less, but replies take longer",
                },
              ],
            }),
          ]
        : fast
          ? [
              buildBooleanOptionDescriptor({
                id: "fastMode",
                label: "Fast Mode",
                currentValue: false,
              }),
            ]
          : []),
      ...hubAccountDescriptors(model),
    ],
  });
}

/** Reads `get_available_models`, which lists only models omp has credentials for. */
export function parseOmpModels(data: unknown, state: unknown): OmpModels | undefined {
  const reported = field(data, "models");
  if (!Array.isArray(reported)) return undefined;
  const configuredLevel = str(state, "configuredThinkingLevel");
  const active = field(state, "model");
  const activeSlug = `${str(active, "provider")}/${str(active, "id")}`;
  const models = new Map<string, ServerProviderModel>();
  for (const model of reported) {
    const provider = nonEmptyTrimmed(str(model, "provider"));
    const id = nonEmptyTrimmed(str(model, "id"));
    if (provider === undefined || id === undefined) continue;
    const slug = `${provider}/${id}`;
    models.set(slug, {
      slug,
      name: nonEmptyTrimmed(str(model, "name")) ?? id,
      subProvider: provider,
      isCustom: false,
      capabilities: modelCapabilities(model, configuredLevel),
    });
  }
  return {
    models: [...models.values()],
    defaultCapabilities: models.get(activeSlug)?.capabilities ?? NO_CAPABILITIES,
  };
}

/** Reads `get_available_commands` or an `available_commands_update` event. */
export function parseOmpCommands(data: unknown): OmpCommands {
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  const skills: Array<ServerProviderSkill> = [];
  for (const command of list(field(data, "commands"))) {
    const name = nonEmptyTrimmed(str(command, "name"));
    if (name === undefined || name === OMP_PLAN_COMMAND || name === OMP_ACCOUNT_COMMAND) continue;
    const description = nonEmptyTrimmed(str(command, "description"));
    const skill = name.startsWith(SKILL_COMMAND_PREFIX)
      ? name.slice(SKILL_COMMAND_PREFIX.length)
      : "";
    // A namespaced skill (`ns/name`) cannot be a `$` mention, so it stays a command.
    if (skill !== "" && !skill.includes("/")) {
      skills.push({
        name: skill,
        // omp does not report the file.
        path: `omp://skill/${encodeURIComponent(skill)}`,
        scope: "agent",
        enabled: true,
        ...(description === undefined ? {} : { description }),
      });
      continue;
    }
    const hint = nonEmptyTrimmed(str(field(command, "input"), "hint"));
    slashCommands.push({
      name,
      ...(description === undefined ? {} : { description }),
      ...(hint === undefined ? {} : { input: { hint } }),
    });
  }
  return { slashCommands, skills };
}

/** Runs `use` against a throwaway omp that starts no tools, extensions, hooks or MCP servers. */
const withDiscovery = <A>(
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
  use: (connection: OmpConnection) => Effect.Effect<A, OmpRpcError, Scope.Scope>,
  launchArgs = ompToollessArgs,
) =>
  launchArgs(settings).pipe(
    Effect.flatMap((args) =>
      makeOmpConnection({
        command: settings.binaryPath || "omp",
        args,
        env: providerProbeEnvironment(environment),
        cwd,
      }),
    ),
    Effect.flatMap(use),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: resolveProviderProbeTimeoutMs("omp", DISCOVERY_TIMEOUT_MS, environment),
      orElse: () =>
        Effect.fail(
          new OmpRpcError({ operation: "discovery", detail: "omp did not answer in time" }),
        ),
    }),
  );

export const discoverOmpCommands = Effect.fn("OmpProviderStatus.discoverOmpCommands")(
  (settings: OmpSettings, environment: NodeJS.ProcessEnv, cwd: string) =>
    withDiscovery(settings, environment, cwd, (connection) =>
      connection.request({ type: "get_available_commands" }).pipe(Effect.map(parseOmpCommands)),
    ),
);

const readOmpInventory = Effect.fnUntraced(function* (connection: OmpConnection) {
  // First: it waits for the catalog refresh, which can renew a sign-in that stopping omp would lose.
  const inventory = yield* connection.request({ type: "get_available_models" });
  const state = yield* connection.request({ type: "get_state" });
  const models = parseOmpModels(inventory, state);
  if (models === undefined) {
    return yield* new OmpRpcError({
      operation: "get_available_models",
      detail: "omp sent an invalid model list",
    });
  }
  const commands = yield* connection
    .request({ type: "get_available_commands" })
    .pipe(Effect.orElseSucceed(() => undefined));
  const logins = yield* readOmpLogins(connection).pipe(Effect.orElseSucceed(() => undefined));
  return { ...models, ...parseOmpCommands(commands), logins };
});

const discoverOmp = (settings: OmpSettings, environment: NodeJS.ProcessEnv, cwd: string) =>
  withDiscovery(settings, environment, cwd, readOmpInventory).pipe(
    Effect.catchTags({
      // A signed-out omp quits like this, and so does one that crashed. Only one without models is
      // signed out: this start names its own model, so its state is not the user's.
      OmpRpcError: (error) =>
        error.operation === "transport"
          ? withDiscovery(settings, environment, cwd, readOmpInventory, ompAccountArgs).pipe(
              Effect.filterOrFail(
                ({ models }) => models.length === 0,
                () => error,
              ),
            )
          : Effect.fail(error),
    }),
  );

const readOmpVersion = Effect.fn("OmpProviderStatus.readOmpVersion")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const binaryPath = settings.binaryPath || "omp";
  const env = providerProbeEnvironment(environment);
  const command = yield* resolveSpawnCommand(binaryPath, ["--version"], { env });
  return yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(command.command, command.args, { cwd, env, shell: command.shell }),
  );
});

const buildSnapshot = Effect.fn("OmpProviderStatus.buildSnapshot")(function* (
  settings: OmpSettings,
  probe: ProviderProbeResult,
  discovered?: OmpModels & OmpCommands,
) {
  return buildServerProvider({
    driver: OMP_PROVIDER,
    presentation: OMP_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: providerModelsFromSettings(
      [
        {
          slug: "default",
          name: "OMP default",
          isCustom: false,
          capabilities: discovered?.defaultCapabilities ?? NO_CAPABILITIES,
        },
        ...(discovered?.models ?? []),
      ],
      settings.customModels,
      NO_CAPABILITIES,
    ),
    ...(discovered === undefined
      ? {}
      : { slashCommands: discovered.slashCommands, skills: discovered.skills }),
    probe,
  });
});

export const buildInitialOmpProviderSnapshot = (
  settings: OmpSettings,
): Effect.Effect<ServerProviderDraft> =>
  buildSnapshot(settings, {
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled ? "Checking oh-my-pi CLI availability..." : DISABLED_MESSAGE,
  });

export const checkOmpProviderStatus = Effect.fn("checkOmpProviderStatus")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
  onLogins: (logins: OmpLogins) => Effect.Effect<void>,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  if (!settings.enabled) return yield* buildInitialOmpProviderSnapshot(settings);
  const failed = (message: string, installed: boolean, version: string | null = null) =>
    buildSnapshot(settings, {
      installed,
      version,
      status: "error",
      auth: { status: "unknown" },
      message,
    });

  const versionResult = yield* readOmpVersion(settings, environment, cwd).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("omp", VERSION_TIMEOUT_MS, environment)),
    Effect.result,
  );
  if (Result.isFailure(versionResult)) {
    return yield* isCommandMissingCause(versionResult.failure)
      ? failed(
          "oh-my-pi CLI (`omp`) is not installed or not on PATH. Install with `bun install -g @oh-my-pi/pi-coding-agent`.",
          false,
        )
      : failed("Failed to run `omp --version`.", true);
  }
  if (Option.isNone(versionResult.success)) {
    return yield* failed("oh-my-pi is installed but `omp --version` timed out.", true);
  }
  const versionRun = versionResult.success.value;
  const version = parseCliVersionResult(versionRun);
  if (version === null) {
    const reason =
      versionRun.code === 0
        ? ""
        : ` ${ompExitReason(versionRun.code, versionRun.stderr, yield* HostProcess.HomeDirectory)}`;
    return yield* failed(
      `oh-my-pi is installed but \`omp --version\` did not report a version.${reason}`,
      true,
    );
  }

  const discovery = yield* discoverOmp(settings, environment, cwd).pipe(Effect.result);
  if (Result.isFailure(discovery)) {
    const { operation, detail } = discovery.failure;
    if (operation === "launch") return yield* failed(detail, true, version);
    yield* Effect.logWarning("oh-my-pi discovery failed.", { operation });
    const snapshot = yield* buildSnapshot(settings, {
      installed: true,
      version,
      status: "ready",
      auth: { status: "unknown" },
      message: `oh-my-pi is installed, but T3 Code could not read its models and commands. ${detail}`,
    });
    // Without this, the registry would take "OMP default" as the whole list and drop the rest.
    return { ...snapshot, modelsIncomplete: true };
  }
  if (discovery.success.logins !== undefined) yield* onLogins(discovery.success.logins);
  const authenticated = discovery.success.models.length > 0;
  return yield* buildSnapshot(
    settings,
    {
      installed: true,
      version,
      status: authenticated ? "ready" : "error",
      auth: {
        status: authenticated ? "authenticated" : "unauthenticated",
        type: "omp",
        label: "oh-my-pi account",
        // It would remove every account at once. Each one has its own removal.
        canLogout: false,
      },
      ...(authenticated
        ? {}
        : {
            message:
              "oh-my-pi is not signed in to a model provider. Sign in to one in this provider's settings, or set its API key.",
          }),
    },
    discovery.success,
  );
});
