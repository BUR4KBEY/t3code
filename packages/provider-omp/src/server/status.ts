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
import { OMP_PROVIDER } from "./capabilities.ts";
import { OMP_THINKING_LABELS, ompToollessArgs } from "./launch.ts";
import { field, makeOmpConnection, type OmpConnection, OmpRpcError, str } from "./rpc.ts";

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

interface OmpCommands {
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

function modelCapabilities(model: unknown, configuredLevel: string | undefined) {
  const thinking = field(model, "thinking");
  const efforts = field(model, "reasoning") === true ? list(field(thinking, "efforts")) : [];
  const canTurnOff =
    field(thinking, "requiresEffort") !== true || field(thinking, "suppressWhenOff") === true;
  const levels = ["auto", ...(canTurnOff ? ["off"] : []), ...efforts].filter(
    (level): level is string =>
      typeof level === "string" && Object.hasOwn(OMP_THINKING_LABELS, level),
  );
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
      ...(supportsFast(model)
        ? [
            buildBooleanOptionDescriptor({
              id: "fastMode",
              label: "Fast Mode",
              currentValue: false,
            }),
          ]
        : []),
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
    if (name === undefined) continue;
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
) =>
  ompToollessArgs(settings).pipe(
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

const discoverOmp = (settings: OmpSettings, environment: NodeJS.ProcessEnv, cwd: string) =>
  withDiscovery(
    settings,
    environment,
    cwd,
    Effect.fnUntraced(function* (connection) {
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
      return { ...models, ...parseOmpCommands(commands) };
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
  const version = parseCliVersionResult(versionResult.success.value);
  if (version === null) {
    return yield* failed(
      "oh-my-pi is installed but `omp --version` did not report a version.",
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
      message: "oh-my-pi is installed, but T3 Code could not read its models and commands.",
    });
    // Without this, the registry would take "OMP default" as the whole list and drop the rest.
    return { ...snapshot, modelsIncomplete: true };
  }
  const authenticated = discovery.success.models.length > 0;
  return yield* buildSnapshot(
    settings,
    {
      installed: true,
      version,
      status: authenticated ? "ready" : "warning",
      auth: {
        status: authenticated ? "authenticated" : "unauthenticated",
        type: "omp",
        label: "oh-my-pi account",
      },
      ...(authenticated
        ? {}
        : {
            message:
              "oh-my-pi has no usable models. Run `omp login` in a terminal, or set a provider's API key.",
          }),
    },
    discovery.success,
  );
});
