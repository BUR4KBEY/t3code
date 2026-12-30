import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import {
  type McpProviderSessionConfig,
  MCP_TOOL_EXPOSURE_HEADER,
  withAgentDeviceEnvironment,
} from "@t3tools/provider-core/server/mcpSession";
import {
  T3_CODE_DEFERRED_PROXY_INSTRUCTIONS,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  buildRuntimeInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ACCOUNT_SOURCE } from "./account.ts";
import { FOLDER_NAMES_SOURCE } from "./folderNames.ts";
import { MCP_SIGN_IN_SOURCE } from "./mcpSignIn.ts";
import { PLAN_SOURCE } from "./plan.ts";
import { secretToolSource } from "./secretTool.ts";
import { SHELL_JOBS_SOURCE } from "./shellJobs.ts";

const encodeConfig = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * omp enforces these itself. A build without the flag or the value exits before its `ready` frame,
 * so a ready process is proof that the mode applies.
 */
const APPROVAL_MODES: Record<RuntimeMode, string> = {
  "approval-required": "always-ask",
  "auto-accept-edits": "write",
  // omp has no reviewed mode, so it asks.
  auto: "always-ask",
  "full-access": "yolo",
};

/** The status line entry that carries usage reports from T3's extension. */
export const OMP_USAGE_STATUS_KEY = "t3-usage";
/** The one that carries T3 tool calls made inside another tool. */
export const OMP_CALL_STATUS_KEY = "t3-call";

/** The one that carries omp's approval rules for the tools of the user's MCP servers. */
export const OMP_APPROVALS_STATUS_KEY = "t3-approvals";

/** Entries of server, tool and rule, as one list of all tools omp has. */
export const decodeOmpApprovals = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Tuple([Schema.String, Schema.String, Schema.Literals(["allow", "prompt", "deny"])]),
    ),
  ),
);

export const decodeOmpNestedCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * One agent's context, spend and prompt cache, in omp's own numbers. `usage.lastModelRequest` is
 * missing until the agent's first reply in this process.
 */
export const decodeOmpUsageReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      /** The subagent's id. Absent for the thread's own agent. */
      agent: Schema.optional(Schema.String),
      /** The session file the numbers are about. */
      file: Schema.optional(Schema.String),
      /** The history was just replaced by a summary, so nothing measured before still holds. */
      compacted: Schema.optional(Schema.Boolean),
      usage: ThreadTokenUsageSnapshot,
    }),
  ),
);

/**
 * RPC has no command for a session's total: `get_session_stats` leaves out background subagents and
 * everything that was compacted or rewound. So this reads what omp's status line reads.
 */
const USAGE_SOURCE = `
// omp loads this module once and calls it for the main session and for each subagent.
const agents = new Map();
const requests = new Map();
const sent = new Map();
let main;
let watched;

function publish(omp, ctx, { replied, compacted } = {}) {
  const { agent, sessionManager } = ctx;
  const context = ctx.getContextUsage();
  if (!main || context?.tokens == null) return;
  const session = omp.AgentRegistry?.global().get(agent.id)?.session;
  if (compacted) requests.delete(agent.id);
  if (replied) {
    const cache = session?.getPromptCacheStatus?.(Date.now(), context.tokens);
    // omp assumes five minutes for a model that declares no lifetime, so that one is not a fact.
    const known =
      cache?.expiresAt > cache?.touchedAt &&
      ctx.model?.promptCache?.[cache.tier] > 0 &&
      (cache.state === "warm" || cache.reason?.kind === "expired");
    requests.set(agent.id, {
      reply: replied,
      usage: {
        model: replied.model,
        startedAt: known ? cache.touchedAt : replied.timestamp,
        promptCacheTtlMs: known ? cache.expiresAt - cache.touchedAt : undefined,
      },
    });
  }
  const spent = sessionManager.getUsageStatistics();
  const own = Math.max(0, spent.cost - spent.subagentCost);
  // A subagent's tree holds the subagent itself; the main session's tree does not.
  const tree = (session?.getSubagentTreeSpend?.().cost ?? 0) - (agent.kind === "sub" ? own : 0);
  // \`task\` results repeat spend that the tree already holds, so omp bills the larger.
  const subagentAmount = Math.max(tree, spent.subagentCost);
  const amount = own + subagentAmount;
  const text = JSON.stringify({
    agent: agent.kind === "sub" ? agent.id : undefined,
    file: sessionManager.getSessionFile(),
    compacted,
    usage: {
      usedTokens: Math.round(context.tokens),
      maxTokens: context.contextWindow > 0 ? context.contextWindow : undefined,
      cost: amount > 0 ? { amount, currency: "USD", subagentAmount } : undefined,
      lastModelRequest: requests.get(agent.id)?.usage,
    },
  });
  if (sent.get(agent.id) === text) return;
  sent.set(agent.id, text);
  // A subagent has no UI of its own.
  main.ui.setStatus(${JSON.stringify(OMP_USAGE_STATUS_KEY)}, text);
}

function watchUsage(pi) {
  // Often runs in a timer, where an error, such as from a session that just closed, would end omp.
  const report = (ctx, change) => {
    try {
      publish(pi.pi, ctx, change);
      for (let id = ctx.agent.parentId; agents.has(id); id = agents.get(id).agent.parentId)
        publish(pi.pi, agents.get(id));
    } catch {}
  };
  const track = (ctx) => {
    agents.set(ctx.agent.id, ctx);
    if (ctx.agent.kind === "main") main = ctx;
    return ctx.agent.kind === "main" || ctx.agent.kind === "sub";
  };
  const opened = (_event, ctx) => {
    if (!track(ctx) || ctx.agent.kind !== "main") return;
    publishFolderNames(pi.pi, ctx);
    const session = pi.pi.AgentRegistry?.global().get(ctx.agent.id)?.session;
    requests.clear();
    // A resumed session does not know what its earlier subagents spent until this ran.
    Promise.resolve(session?.hydratePersistedSubagents?.()).then(() => report(ctx), () => {});
    if (!session || session === watched) return;
    watched = session;
    session.subscribe?.((event) => {
      const compacted = /^(auto|manual)_compaction_end$/.test(event.type) && !!event.result;
      if (!compacted && event.type !== "cache_warming_end") return;
      const replied = compacted ? undefined : requests.get(ctx.agent.id)?.reply;
      setTimeout(() => report(ctx, { compacted: compacted || undefined, replied }), 0);
    });
  };
  for (const event of ["session_start", "session_switch", "session_branch", "session_tree"])
    pi.on(event, opened);
  const replied = ({ message }) =>
    message.role === "assistant" && !["error", "aborted"].includes(message.stopReason)
      ? { replied: message }
      : undefined;
  // omp books a reply after this event, and ends the turn only once the reply's tools are done.
  pi.on("message_end", (event, ctx) => {
    if (event.message.role === "assistant" && track(ctx))
      setTimeout(() => report(ctx, replied(event)), 0);
  });
  pi.on("turn_end", (event, ctx) => void (track(ctx) && report(ctx, replied(event))));
  pi.on("agent_end", (_event, ctx) => void (track(ctx) && report(ctx)));
}
`;

/**
 * omp's frames do not describe a call made inside an eval cell, or by a shell job after its command
 * returned. The adapter drops the calls of a running command, which that command's frames list.
 */
const CALLS_SOURCE = `
function watchCalls(pi) {
  pi.on("tool_result", ({ toolCallId, parentToolCallId, input, details, isError }, { agent }) => {
    const { serverName, mcpToolName, structuredContent } = details ?? {};
    if (!main || !parentToolCallId || isError || serverName !== "t3-code" || !structuredContent) return;
    const small = JSON.stringify(input).length < 16384;
    const text = JSON.stringify({
      agent: agent.kind === "sub" ? agent.id : undefined,
      toolCallId,
      parentToolCallId,
      input: small ? input : { name: input.name },
      details: { serverName, mcpToolName, structuredContent },
    });
    // Clients read nothing from a longer result.
    if (text.length < 262144) main.ui.setStatus(${JSON.stringify(OMP_CALL_STATUS_KEY)}, text);
  });
}
`;

/**
 * An app panel's calls do not go through omp, so T3 needs its rules for them. omp keys a rule by the
 * tool's registered name, or for `deny` and `prompt` by the older name without digits.
 */
const APPROVALS_SOURCE = `
// Static, a build of omp without this module would refuse the whole extension.
const registry = await import("@oh-my-pi/pi-coding-agent/config/registry").catch(() => undefined);

function watchApprovals(pi) {
  const setting = registry?.lookup("tools.approval");
  if (!setting) return;
  const letters = (name) => name.replace(/[^a-z]+/g, "");
  let published;
  const publish = () => {
    if (!main) return;
    const rules = Object.entries(setting.get(pi.pi.settings) ?? {}).map(([name, rule]) => [
      name,
      String(rule).trim().toLowerCase(),
    ]);
    const find = (matches, values) =>
      values.find((value) => rules.some(([name, rule]) => rule === value && matches(name)));
    const tools = pi.getAllTools().flatMap(({ name, mcpServerName, mcpToolName }) => {
      if (!mcpServerName || !mcpToolName || mcpServerName === "t3-code") return [];
      const rule =
        find((key) => key === name, ["deny", "prompt", "allow"]) ??
        find((key) => letters(key) === letters(name), ["deny", "prompt"]) ??
        "allow";
      return [[mcpServerName, mcpToolName, rule]];
    });
    const text = JSON.stringify(tools);
    if (text === published) return;
    published = text;
    main.ui.setStatus(${JSON.stringify(OMP_APPROVALS_STATUS_KEY)}, text);
  };
  // Not at the start: T3 drops what an extension reports before the connection is open. A panel
  // exists only after a call.
  pi.on("tool_result", ({ details }) => {
    if (details?.serverName && details.serverName !== "t3-code") publish();
  });
  setting.listen(pi.pi.settings, () => published !== undefined && publish());
}
`;

/**
 * Outside its terminal omp goes on with a goal by itself only if this setting names RPC. It would also
 * do so on opening a session with an active goal, such as a fork's copy, so this waits until T3 has
 * paused that goal or a turn starts. A value the user set stays.
 */
const GOALS_SOURCE = `
function continueGoals(pi) {
  const setting = registry?.lookup("goal.continuationModes");
  if (!setting || setting.isConfigured(pi.pi.settings)) return;
  const enable = () => setting.override(pi.pi.settings, ["rpc"]);
  pi.on("before_agent_start", enable);
  pi.on("goal_updated", ({ goal }) => {
    if (goal?.status !== "active") enable();
  });
}
`;

/** Unlike other agents, omp needs no call to wait: T3 already waits for all of its jobs. */
const BACKGROUND_WAIT_INSTRUCTIONS =
  'T3 shows this thread as waiting until your background jobs and the commands you started with `&` have ended. Two kinds need a call to `t3_background_wait` with `taskIds: ["<job id>"]` before you end your turn: `waiting: false` for one that just keeps running (a dev server), `needsUserAction: true` for one that only the user can finish (a sign-in). It keeps running. Other jobs need no call.';

function instructionsSource(
  mcpSession: McpProviderSessionConfig | undefined,
  runtimeFile: string,
): string {
  const instructions =
    mcpSession === undefined
      ? ""
      : [
          t3OrchestrationSystemPrompt(
            true,
            mcpSession.capabilities?.has("device") === true,
            mcpSession.capabilities?.has("preview") === true || mcpSession.browserToolsAvailable,
          ),
          T3_CODE_DEFERRED_PROXY_INSTRUCTIONS,
          BACKGROUND_WAIT_INSTRUCTIONS,
          PULL_REQUEST_LINKING_INSTRUCTIONS,
        ].join("\n\n");
  // omp also loads this into every subagent session; only the thread's own agent orchestrates.
  return `
  const instructions = ${JSON.stringify(instructions)};
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    // The prompt can name a saved secret that equals a folder's name.
    publishFolderNames(pi.pi, ctx);
    // The model and the folders can change while omp runs.
    const added = [instructions, readFileSync(${JSON.stringify(runtimeFile)}, "utf8")].filter(Boolean);
    return { systemPrompt: [...event.systemPrompt, ...added] };
  });`;
}

const extensionSource = (
  mcpSession: McpProviderSessionConfig | undefined,
  runtimeFile: string,
) => `import { readFileSync, statSync } from "node:fs";
${FOLDER_NAMES_SOURCE}${USAGE_SOURCE}${CALLS_SOURCE}${APPROVALS_SOURCE}${GOALS_SOURCE}${MCP_SIGN_IN_SOURCE}${PLAN_SOURCE}${ACCOUNT_SOURCE}${SHELL_JOBS_SOURCE}${mcpSession === undefined ? "" : secretToolSource(mcpSession)}
export default function t3Code(pi) {
  watchUsage(pi);
  watchCalls(pi);
  watchApprovals(pi);
  continueGoals(pi);
  watchMcpServers(pi);
  watchShellJobs(pi);
  addPlanCommand(pi);
  addAccountCommand(pi);${mcpSession === undefined ? "" : "\n  addSecretTool(pi);"}${instructionsSource(mcpSession, runtimeFile)}
}
`;

/**
 * omp reads MCP strings as templates: `${VAR}` anywhere, and in variables and headers also a leading
 * `!` (runs a shell command) or a bare variable name. Values it would misread go through the
 * environment, which it substitutes once and never rescans.
 */
function mcpConfig(mcpSession: McpProviderSessionConfig, env: NodeJS.ProcessEnv) {
  let stashed = 0;
  const stash = (value: string) => {
    const name = `T3_OMP_MCP_VALUE_${stashed++}`;
    env[name] = value;
    return name;
  };
  const text = (value: string) => (value.includes("${") ? `\${${stash(value)}}` : value);
  const variables = (record: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(record).map(([name, value]) => [
        name,
        value.includes("${") || value.startsWith("!") || env[value] ? stash(value) : value,
      ]),
    );
  return {
    mcpServers: Object.fromEntries([
      ...(mcpSession.tools?.servers ?? []).map(({ name, transport }) => [
        name,
        transport.type === "stdio"
          ? {
              type: "stdio",
              command: text(transport.command),
              args: transport.args.map(text),
              env: variables(mcpServerVariableRecord(transport.env)),
            }
          : {
              type: "http",
              url: text(transport.url),
              headers: variables(mcpServerVariableRecord(transport.headers)),
            },
      ]),
      [
        "t3-code",
        {
          type: "http",
          url: mcpSession.endpoint,
          headers: variables({
            Authorization: mcpSession.authorizationHeader,
            [MCP_TOOL_EXPOSURE_HEADER]: "deferred-proxy",
          }),
        },
      ],
    ]),
  };
}

/**
 * The arguments and environment that give one omp process its thread's permission mode, folders,
 * usage reports, T3 tools and instructions. Append `args` after the user's own. The mode is fixed for
 * the life of the process; `writeRuntime` updates the model, folders and feedback setting omp's agent
 * is told from its next run on.
 */
export const prepareOmpIntegration = Effect.fn("prepareOmpIntegration")(function* (input: {
  readonly cacheDir: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpSession: McpProviderSessionConfig | null | undefined;
  readonly runtimeMode: RuntimeMode;
  /** The thread's folders. */
  readonly folders: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">;
}) {
  const mcpSession = input.mcpSession ?? undefined;
  const env = { ...withAgentDeviceEnvironment(input.environment, mcpSession) };
  // A T3 server started by an agent inherits that agent's credentials.
  for (const name of Object.keys(env)) {
    if (/^T3_(ACP_|OMP_)?MCP_/.test(name)) delete env[name];
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(input.cacheDir, { recursive: true });
  // The token lives in a private file, not in arguments or in the environment omp's shells inherit.
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: input.cacheDir,
    prefix: "omp-",
  });
  const write = (name: string, content: string) =>
    fs.writeFileString(path.join(directory, name), content, { mode: 0o600 });
  yield* write(
    "package.json",
    encodeConfig({ name: "t3-code", type: "module", omp: { extensions: ["./index.js"] } }),
  );
  const writeRuntime = ({
    agentFeedback,
    ...runtime
  }: Pick<
    Parameters<typeof buildRuntimeInstructions>[0],
    "agentFeedback" | "model" | "modelName" | "runtimePolicy"
  >) =>
    write(
      "runtime.txt",
      buildRuntimeInstructions({
        ...runtime,
        harness: "oh-my-pi",
        agentFeedback: mcpSession === undefined ? "off" : (agentFeedback ?? "off"),
        pullRequestLinking: false,
      }),
    );
  yield* writeRuntime({ runtimePolicy: input.folders });
  yield* write("index.js", extensionSource(mcpSession, path.join(directory, "runtime.txt")));
  if (mcpSession !== undefined) yield* write(".mcp.json", encodeConfig(mcpConfig(mcpSession, env)));
  return {
    args: [
      "--approval-mode",
      APPROVAL_MODES[input.runtimeMode],
      // Loads each folder's AGENTS.md and names it to subagents too. It grants nothing: omp's
      // permission modes judge the tool, never the path.
      ...(input.folders.workspace?.extraRoots ?? []).flatMap((root) => ["--add-dir", root]),
      "--extension",
      directory,
    ],
    env,
    writeRuntime,
  };
});
