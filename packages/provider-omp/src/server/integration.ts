import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type McpProviderSessionConfig,
  MCP_TOOL_EXPOSURE_HEADER,
  withAgentDeviceEnvironment,
} from "@t3tools/provider-core/server/mcpSession";
import {
  T3_CODE_DEFERRED_PROXY_INSTRUCTIONS,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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

function extensionSource(mcpSession: McpProviderSessionConfig): string {
  const instructions = [
    t3OrchestrationSystemPrompt(
      true,
      mcpSession.capabilities?.has("device") === true,
      mcpSession.capabilities?.has("preview") === true || mcpSession.browserToolsAvailable,
    ),
    T3_CODE_DEFERRED_PROXY_INSTRUCTIONS,
    PULL_REQUEST_LINKING_INSTRUCTIONS,
  ].join("\n\n");
  // omp also loads this into every subagent session; only the thread's own agent orchestrates.
  return `const instructions = ${JSON.stringify(instructions)};

export default function t3Code(pi) {
  pi.on("before_agent_start", (event, ctx) =>
    ctx.agent.kind === "main" ? { systemPrompt: [...event.systemPrompt, instructions] } : undefined,
  );
}
`;
}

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
 * The arguments and environment that give one omp process its thread's permission mode, T3 tools and
 * instructions. Append `args` after the user's own. The mode is fixed for the life of the process.
 */
export const prepareOmpIntegration = Effect.fn("prepareOmpIntegration")(function* (input: {
  readonly cacheDir: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpSession: McpProviderSessionConfig | null | undefined;
  readonly runtimeMode: RuntimeMode;
}) {
  const mcpSession = input.mcpSession ?? undefined;
  const env = { ...withAgentDeviceEnvironment(input.environment, mcpSession) };
  // A T3 server started by an agent inherits that agent's credentials.
  for (const name of Object.keys(env)) {
    if (/^T3_(ACP_|OMP_)?MCP_/.test(name)) delete env[name];
  }
  const args = ["--approval-mode", APPROVAL_MODES[input.runtimeMode]];
  if (mcpSession === undefined) return { args, env };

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
  yield* write("index.js", extensionSource(mcpSession));
  yield* write(".mcp.json", encodeConfig(mcpConfig(mcpSession, env)));
  return { args: [...args, "--extension", directory], env };
});
