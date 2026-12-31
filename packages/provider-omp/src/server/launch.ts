import { trimUnescapedCliArgEdges } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  HUB_ACCOUNT_OPTION_ID,
  hubAliasedModel,
} from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import type { OmpSettings } from "../settings.ts";
import { field, type OmpConnection, OmpRpcError, str } from "./rpc.ts";

/** "value" flags take the next argument whatever it looks like. */
const FLAGS: Readonly<Record<string, "controlled" | "value" | "switch">> = {
  // The protocol, its dialogs and T3's own tools.
  "--mode": "controlled",
  "--no-ui": "controlled",
  "--no-tools": "controlled",
  "--trusted-extension": "controlled",
  // The thread's runtime mode decides what needs approval.
  "--approval-mode": "controlled",
  "--auto-approve": "controlled",
  "--yolo": "controlled",
  "--plan-yolo": "controlled",
  "--plan-yolo-into": "controlled",
  // The thread decides which session runs, and where.
  "--continue": "controlled",
  "-c": "controlled",
  "--resume": "controlled",
  "-r": "controlled",
  "--session": "controlled",
  "--session-id": "controlled",
  "--restore": "controlled",
  "--fork": "controlled",
  "--from-claude": "controlled",
  "--from-codex": "controlled",
  "--from-agy": "controlled",
  "--no-session": "controlled",
  "--cwd": "controlled",
  // One-shot commands that never serve RPC.
  "--alias": "controlled",
  "--export": "controlled",
  "--goal": "controlled",
  "--help": "controlled",
  "-h": "controlled",
  "--output-schema": "controlled",
  "--output-schema-mode": "controlled",
  "--print": "controlled",
  "-p": "controlled",
  "--version": "controlled",
  "-v": "controlled",

  "--add-dir": "value",
  "--agent-name": "value",
  "--api-key": "value",
  "--append-system-prompt": "value",
  "--config": "value",
  "--extension": "value",
  "-e": "value",
  "--hook": "value",
  "--max-cost": "value",
  "--max-fps": "value",
  "--max-time": "value",
  "--model": "value",
  "--models": "value",
  "--motion": "value",
  "--only-mcp": "value",
  "--plan": "value",
  "--plugin-dir": "value",
  "--prepaint": "value",
  "--preset": "value",
  "--prewalk-into": "value",
  "--profile": "value",
  "--prompt-cache-key": "value",
  "--provider": "value",
  "--provider-session-id": "value",
  "--service-tier": "value",
  "--session-dir": "value",
  "--skill": "value",
  "--skills": "value",
  "--slow": "value",
  "--smol": "value",
  "--spinner-interval": "value",
  "--system-prompt": "value",
  "--system-prompt-template": "value",
  "--thinking": "value",
  "--tools": "value",
  "--warn-cost": "value",

  "--advisor": "switch",
  "--allow-home": "switch",
  "--external-thinking": "switch",
  "--hide-thinking": "switch",
  "--no-context-files": "switch",
  "--no-extensions": "switch",
  "--no-judge": "switch",
  "--no-lsp": "switch",
  "--no-prewalk": "switch",
  "--no-pty": "switch",
  "--no-rules": "switch",
  "--no-skills": "switch",
  "--no-spotlight": "switch",
  "--no-title": "switch",
  "--offline": "switch",
  "--prewalk": "switch",
  "--print-thoughts": "switch",
  "--wait-async": "switch",
};

/** What a process without tools or extensions needs to find the same account, models and skills. */
const TOOLLESS_FLAGS: Readonly<Record<string, true>> = {
  "--api-key": true,
  "--config": true,
  "--model": true,
  "--models": true,
  "--no-skills": true,
  "--offline": true,
  "--plugin-dir": true,
  "--preset": true,
  "--profile": true,
  "--provider": true,
  "--skill": true,
  "--skills": true,
  "--thinking": true,
};

/** Those of them that omp would look up in its working directory. */
const PATH_FLAGS: Readonly<Record<string, true>> = { "--config": true, "--plugin-dir": true };

const flagName = (arg: string) => (arg.startsWith("--") ? arg.split("=", 1)[0]! : arg);

const launchError = (detail: string) => new OmpRpcError({ operation: "launch", detail });

/** Splits launch arguments into one entry per flag, with its value. */
const parseLaunchArgs = Effect.fn("OmpLaunch.parseLaunchArgs")(function* (launchArgs: string) {
  const args = tokenizeCliArgs(trimUnescapedCliArgEdges(launchArgs));
  // Checked even where a value belongs: omp may read that argument as a flag after all.
  const controlled = args.map(flagName).find((name) => FLAGS[name] === "controlled");
  if (controlled !== undefined) {
    return yield* launchError(
      `Launch argument '${controlled}' is controlled by T3 Code and cannot be set.`,
    );
  }
  const flags: Array<ReadonlyArray<string>> = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const next = args[index + 1];
    if (!arg.startsWith("-") || arg === "-" || arg === "--") {
      return yield* launchError(`Launch arguments cannot include the prompt '${arg}'.`);
    }
    if (FLAGS[arg] === "value") {
      // Without this, omp would take the first argument T3 appends as the value.
      if (next === undefined) {
        return yield* launchError(`Launch argument '${arg}' requires a value.`);
      }
      flags.push([arg, next]);
      index += 1;
    } else if (FLAGS[flagName(arg)] !== undefined) {
      flags.push([arg]);
    } else if (!arg.startsWith("--")) {
      return yield* launchError(`Launch argument '${arg}' is not supported.`);
    } else if (!arg.includes("=") && next !== undefined && !/^[-@]/.test(next)) {
      // An extension's own flag may take a value.
      flags.push([arg, next]);
      index += 1;
    } else {
      flags.push([arg]);
    }
  }
  return flags;
});

/** Arguments of a thread's omp process. Append the permission mode and T3's extension. */
export const ompLaunchArgs = Effect.fn("OmpLaunch.ompLaunchArgs")(function* (
  settings: Pick<OmpSettings, "launchArgs">,
): Effect.fn.Return<ReadonlyArray<string>, OmpRpcError> {
  const flags = yield* parseLaunchArgs(settings.launchArgs);
  // Without --allow-home, omp moves a session opened in the home folder to ~/tmp.
  return ["--mode", "rpc-ui", "--allow-home", ...flags.flat()];
});

/**
 * Arguments of a short-lived omp process that saves no session. `--no-tools` also keeps it from
 * starting MCP servers, language servers, extensions and hooks. `resolvePath` places the user's
 * relative paths when omp runs in another folder than the project.
 */
export const ompToollessArgs = Effect.fn("OmpLaunch.ompToollessArgs")(function* (
  settings: Pick<OmpSettings, "launchArgs">,
  resolvePath: (value: string) => string = (value) => value,
): Effect.fn.Return<ReadonlyArray<string>, OmpRpcError> {
  const flags = yield* parseLaunchArgs(settings.launchArgs);
  return [
    "--mode",
    "rpc",
    "--allow-home",
    ...flags
      .filter(([flag]) => TOOLLESS_FLAGS[flagName(flag!)])
      .flatMap(([flag, next]) => {
        const name = flagName(flag!);
        if (!PATH_FLAGS[name]) return next === undefined ? [flag!] : [flag!, next];
        return [name, resolvePath(next ?? flag!.slice(name.length + 1))];
      }),
    "--no-session",
    "--no-tools",
  ];
});

/**
 * Arguments of a short-lived omp process that copies a saved session into a new one. Only this start
 * option copies a session another process holds, and it works in the folder omp runs in.
 */
export const ompForkArgs = Effect.fn("OmpLaunch.ompForkArgs")(function* (
  settings: Pick<OmpSettings, "launchArgs">,
  sessionFile: string,
): Effect.fn.Return<ReadonlyArray<string>, OmpRpcError> {
  const flags = yield* parseLaunchArgs(settings.launchArgs);
  return [
    "--mode",
    "rpc",
    "--allow-home",
    ...flags
      .filter(([flag]) => {
        const name = flagName(flag!);
        return TOOLLESS_FLAGS[name] || name === "--session-dir";
      })
      .flat(),
    "--no-tools",
    "--fork",
    sessionFile,
  ];
});

/**
 * Arguments of a short-lived omp process that only manages accounts. omp quits at startup without a
 * usable model, but takes one named in full without checking its sign-in, so this runs signed out.
 * shortcut: fails if omp's `disabledProviders` has `openai`, or omp drops this model; pick another then.
 */
export const ompAccountArgs = Effect.fn("OmpLaunch.ompAccountArgs")(function* (
  settings: Pick<OmpSettings, "launchArgs">,
): Effect.fn.Return<ReadonlyArray<string>, OmpRpcError> {
  const flags = yield* parseLaunchArgs(settings.launchArgs);
  return [
    "--mode",
    "rpc",
    "--allow-home",
    ...flags.filter(([flag]) => ["--config", "--profile"].includes(flagName(flag!))).flat(),
    "--model",
    "openai/gpt-5",
    "--no-session",
    "--no-tools",
  ];
});

/** What the user runs in a terminal for a sign-in omp only offers there. */
export const ompLoginCommand = Effect.fn("OmpLaunch.ompLoginCommand")(function* (
  settings: Pick<OmpSettings, "binaryPath" | "launchArgs">,
  providerId: string,
): Effect.fn.Return<string, OmpRpcError> {
  const flags = yield* parseLaunchArgs(settings.launchArgs);
  return [
    settings.binaryPath || "omp",
    ...flags.filter(([flag]) => flagName(flag!) === "--profile").flat(),
    "login",
    providerId,
  ].join(" ");
});

export const OMP_THINKING_LABELS: Readonly<Record<string, string>> = {
  auto: "Auto",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  persistent: "Persistent",
};

export function activeModel(state: unknown) {
  const model = field(state, "model");
  const provider = str(model, "provider");
  const modelId = str(model, "id");
  return provider === undefined || modelId === undefined ? undefined : { provider, modelId };
}

/** omp also splits `provider/model` at the first slash; model ids may contain more. */
export function parseModelSlug(slug: string) {
  const separator = slug.indexOf("/");
  return separator <= 0 || separator === slug.length - 1
    ? undefined
    : { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

/** omp reports a subagent's model with its thinking level, as in `anthropic/claude-opus-5-5:high`. */
export function splitThinkingLevel(slug: string): readonly [slug: string, level?: string] {
  const at = slug.lastIndexOf(":");
  const level = slug.slice(at + 1);
  return at > 0 && Object.hasOwn(OMP_THINKING_LABELS, level) ? [slug.slice(0, at), level] : [slug];
}

export const selectedModel = (selection: ModelSelection, baseline: unknown) =>
  selection.model === "default" ? activeModel(baseline) : parseModelSlug(selection.model);

/** Slow that is not saved in omp's settings, where turning it on would reach every other session. */
const hasSessionSlow = (state: unknown) => str(state, "slowModeScope") === "session";

function liveSpeed(state: unknown) {
  if (hasSessionSlow(state) && field(state, "slowModeEnabled") === true) return "slow";
  return field(state, "fastModeEnabled") === true && field(state, "fastModeSupported") !== false
    ? "fast"
    : "default";
}

/**
 * The picked speed. A model with Slow has one option for both, since omp runs either Fast or Slow.
 * Threads from before Slow, and custom models, have only the Fast switch.
 */
function selectedSpeed(selection: ModelSelection, state: unknown) {
  const speed =
    (hasSessionSlow(state)
      ? getModelSelectionStringOptionValue(selection, "serviceTier")
      : undefined) ??
    (getModelSelectionBooleanOptionValue(selection, "fastMode") === true ? "fast" : "default");
  // Clients can leave an unset option out, so that must turn the paid tier off.
  return speed === "slow" || (speed === "fast" && field(state, "fastModeSupported") !== false)
    ? speed
    : "default";
}

/**
 * How `selection` must change to follow omp from one `get_state` to a later one. Only what omp
 * changed counts: a level the model does not offer already differs from the selection before.
 */
export function followedSelection(selection: ModelSelection, before: unknown, after: unknown) {
  const from = activeModel(before);
  const to = activeModel(after);
  const model =
    to && (from?.provider !== to.provider || from.modelId !== to.modelId)
      ? `${to.provider}/${to.modelId}`
      : selection.model;
  const changes: Array<{ id: string; from?: string | boolean; to: string | boolean }> = [];
  const follow = (id: string, to: string | boolean) => {
    const from = selection.options?.find((option) => option.id === id)?.value;
    if (from !== to) changes.push({ id, ...(from === undefined ? {} : { from }), to });
  };
  const level = str(after, "configuredThinkingLevel");
  const levels = field(after, "thinkingLevels");
  if (
    level !== undefined &&
    level !== str(before, "configuredThinkingLevel") &&
    Object.hasOwn(OMP_THINKING_LABELS, level) &&
    Array.isArray(levels) &&
    levels.includes(level)
  )
    follow("thinking", level);
  const speed = liveSpeed(after);
  const hasSlow = hasSessionSlow(after);
  // Also moves an earlier pick on the Fast switch over to the option the picker has now.
  if (hasSlow && (speed !== liveSpeed(before) || speed !== "default")) follow("serviceTier", speed);
  if (
    (speed === "fast") !== (liveSpeed(before) === "fast") &&
    (!hasSlow || selection.options?.some(({ id }) => id === "fastMode"))
  )
    follow("fastMode", speed === "fast");
  if (model === selection.model && changes.length === 0) return undefined;
  // An account serves one vendor only, and a hub's aliases put GPT models on the Claude provider.
  const leftVendor =
    model !== selection.model &&
    (from?.provider !== to?.provider ||
      !hubAliasedModel(from?.modelId ?? "") !== !hubAliasedModel(to?.modelId ?? ""));
  const kept = selection.options?.filter(
    ({ id }) =>
      !changes.some((change) => change.id === id) && !(leftVendor && id === HUB_ACCOUNT_OPTION_ID),
  );
  return {
    ...(model === selection.model ? {} : { modelChange: { from: selection.model, to: model } }),
    changes,
    selection: {
      ...selection,
      model,
      options: [...(kept ?? []), ...changes.map(({ id, to }) => ({ id, value: to }))],
    } satisfies ModelSelection,
  };
}

/**
 * Puts the session on the selected model, thinking level and speed, and returns omp's state after
 * it. `baseline` is `get_state` from the start of the session: "default" and an unset thinking level
 * go back to it. Compares with the live state, since `/model`, `/effort`, `/fast` and `/slow` change
 * it too and `set_model` resets the provider's session even for the same model.
 */
export const applyOmpModel = Effect.fn("OmpLaunch.applyOmpModel")(function* (
  connection: Pick<OmpConnection, "request">,
  selection: ModelSelection,
  baseline: unknown,
  // Sets the model again: a session keeps the request headers its model had when it was set.
  reselect = false,
): Effect.fn.Return<unknown, OmpRpcError> {
  const target = selectedModel(selection, baseline);
  if (target === undefined && selection.model !== "default") {
    return yield* new OmpRpcError({
      operation: "set_model",
      detail: `Model '${selection.model}' must use the provider/model format.`,
    });
  }
  let state = yield* connection.request({ type: "get_state" });
  let changed = false;
  const active = activeModel(state);
  if (
    target !== undefined &&
    (reselect || active?.provider !== target.provider || active.modelId !== target.modelId)
  ) {
    yield* connection.request({ type: "set_model", ...target });
    // The thinking level and the speeds depend on the model.
    state = yield* connection.request({ type: "get_state" });
  }

  const level =
    getModelSelectionStringOptionValue(selection, "thinking") ??
    str(baseline, "configuredThinkingLevel");
  if (
    level !== undefined &&
    Object.hasOwn(OMP_THINKING_LABELS, level) &&
    level !== str(state, "configuredThinkingLevel")
  ) {
    yield* connection.request({ type: "set_thinking_level", level });
    changed = true;
  }

  const speed = selectedSpeed(selection, state);
  const running = liveSpeed(state);
  if (speed !== running) {
    // Turning one on turns the other off.
    yield* connection.request({
      type: (speed === "default" ? running : speed) === "slow" ? "set_slow_mode" : "set_fast_mode",
      enabled: speed !== "default",
    });
    changed = true;
  }
  return changed ? yield* connection.request({ type: "get_state" }) : state;
});
