import { OrchestratorMcpRequestSecretInput } from "@t3tools/contracts/orchestratorMcp";
import {
  MCP_SECRET_WAIT_HEADER,
  type McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Struct from "effect/Struct";

const DESCRIPTION =
  'Ask the user for secrets in a private card. Returns once they answer, however long that takes. One value per single-line input; never combine values in one. Open it, don\'t offer it. Returns one-use `secretRef`, or `delivery: "file"` a file read only in its command, e.g. `adb pair <ip:port> "$(cat <file>)"`. Asked how: call now. Sign-in link: `url`. Pasted secret for child/script: `value`. Never from an old thread.';

/** Without its time limit: the agent stands still until the user answers. */
const Input = OrchestratorMcpRequestSecretInput.mapFields(Struct.omit(["timeoutMs"]));

/**
 * Part of T3's extension: `request_secret` as a tool of its own. omp runs T3's MCP tools inside its
 * bash, which goes on without the answer after 60 seconds and ends the call at 300, so that route is
 * closed. omp's host tools would not do: they ask for approval in every mode but full access, do not
 * reach subagents, and T3's own `fetch` gives up on an unanswered request after five minutes.
 */
export const secretToolSource = ({
  endpoint,
  authorizationHeader,
}: Pick<McpProviderSessionConfig, "endpoint" | "authorizationHeader">) => `
async function callT3Tool(name, args, signal) {
  const url = ${JSON.stringify(endpoint)};
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: ${JSON.stringify(authorizationHeader)},
    ${JSON.stringify(MCP_SECRET_WAIT_HEADER)}: "unlimited",
  };
  const post = async (message) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    // Without this, Bun gives up while the user is still typing.
    const response = await fetch(url, { method: "POST", headers, body, signal, timeout: false });
    const session = response.headers.get("mcp-session-id");
    if (session) headers["mcp-session-id"] = session;
    const text = await response.text();
    if (!response.ok) throw new Error("T3 Code answered with HTTP " + response.status);
    if (message.id === undefined) return;
    const replies = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\\n").flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : []))
      : [text];
    const reply = replies.map((line) => JSON.parse(line)).find(({ id }) => id === message.id);
    if (!reply?.result) throw new Error(reply?.error?.message ?? "T3 Code did not answer");
    return reply.result;
  };
  try {
    const clientInfo = { name: "t3-code-omp", version: "1" };
    const { protocolVersion } = await post({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
    });
    headers["mcp-protocol-version"] = protocolVersion;
    await post({ method: "notifications/initialized" });
    return await post({ id: 2, method: "tools/call", params: { name, arguments: args } });
  } finally {
    if (headers["mcp-session-id"]) fetch(url, { method: "DELETE", headers }).catch(() => {});
  }
}

let openCards = 0;
function addSecretTool(pi) {
  // omp refreshes its prompt cache during a long call, which is a model request or a compaction.
  pi.on("cache_warming_decision", () => (openCards > 0 ? { action: "stop" } : undefined));
  pi.registerTool({
    name: "request_secret",
    label: "Request a secret from the user",
    description: ${JSON.stringify(DESCRIPTION)},
    parameters: ${JSON.stringify(toJsonSchemaObject(Input))},
    // The user decides in the card itself.
    approval: "read",
    loadMode: "essential",
    async execute(_id, args, signal) {
      openCards++;
      const result = await callT3Tool("request_secret", args, signal).finally(() => openCards--);
      const text = (result.content ?? []).map((part) => part.text ?? "").join("\\n");
      if (result.isError) throw new Error(text || "request_secret failed");
      return { content: [{ type: "text", text }], details: {} };
    },
  });
  pi.on("tool_call", ({ toolName, input }) => {
    const wanted =
      toolName === "mcp__t3_code_request_secret" ||
      (toolName === "mcp__t3_code_tool_call" && input?.name === "request_secret");
    if (!wanted || !pi.getActiveTools().includes("request_secret")) return;
    const reason =
      "A command stops waiting for the user after 60 seconds. Call your request_secret tool with the same arguments instead.";
    return { block: true, reason };
  });
}
`;
