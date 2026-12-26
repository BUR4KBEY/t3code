/**
 * Bumped on any wire change; T3 ignores a bridge that says another version.
 * The extension source is embedded so it ships inside every server build, single executables included.
 */
export const OMP_BRIDGE_PROTOCOL_VERSION = 5;

/** Environment variable that tells the extension where T3's bridge socket listens. */
export const OMP_BRIDGE_SOCKET_ENV = "T3_OMP_BRIDGE_SOCKET";

// Plain ESM for omp's extension loader. A main session shares one module with its subagents, but
// each main session in the process (a new one, then its fork) loads its own copy and socket.
export const OMP_BRIDGE_EXTENSION_SOURCE = `import * as net from "node:net";

const VERSION = ${OMP_BRIDGE_PROTOCOL_VERSION};
const OUTPUT_LIMIT = 16000;
const socketPath = process.env.${OMP_BRIDGE_SOCKET_ENV};
const children = new Map();
// omp's package exports; set by the factory.
let omp;
let main;
let socket;
let pending = "";

function send(message) {
  if (socket !== undefined) socket.write(JSON.stringify(message) + "\\n");
}

function connect() {
  if (socket !== undefined || !socketPath) return;
  socket = net.createConnection(socketPath);
  socket.setEncoding("utf8");
  socket.unref();
  socket.on("error", () => {});
  socket.on("close", () => {
    socket = undefined;
  });
  socket.on("data", (chunk) => {
    pending += chunk;
    let index;
    while ((index = pending.indexOf("\\n")) >= 0) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message && message.t === "cancel") cancelChild(message.agentId);
      if (message && message.t === "fast") answerFast(message);
      if (message && message.t === "rewind") rewind(message);
    }
  });
  send({ t: "hello", version: VERSION });
}

// Aborting a subagent leaves its background jobs running, including a long foreground
// bash that omp moved to the background, so cancel them through its live session.
function cancelChild(agentId) {
  const ctx = children.get(agentId);
  if (ctx === undefined) {
    // A queued child has no session yet, so end the main agent's job that would start it.
    try {
      if (main) cancelJobs(main, (item) => item.type === "task" && item.label === agentId);
    } catch {}
    return;
  }
  // A child idle until its jobs report back gets no agent_end from abort, so report it here.
  const idle = ctx.isIdle();
  Promise.resolve(ctx.abort())
    .catch(() => {})
    .then(() => cancelJobs(ctx, () => true))
    .catch(() => {})
    .then(() => {
      if (idle) send({ t: "end", agent: who(ctx), status: "cancelled", result: null });
    });
}

function cancelJobs(ctx, matches) {
  const session = omp?.AgentRegistry?.global().get(ctx.agent.id)?.session;
  const snapshot = ctx.getAsyncJobSnapshot();
  if (!session || !snapshot) return;
  for (const item of snapshot.running) {
    if (matches(item)) session.cancelAsyncJob(item.id);
  }
}

// omp hides a value everywhere once any environment variable, password or saved secret equals it,
// so a project whose dev password is its own name loses its folder name. T3 already shows the
// thread's folder, so values that occur in that path are the only ones it may see.
let lastNames = "{}";
function publishNames(ctx) {
  const names = {};
  try {
    const obfuscator = omp?.AgentRegistry?.global().get(ctx.agent.id)?.session?.obfuscator;
    if (!obfuscator) return;
    for (const placeholder of obfuscator.obfuscate(ctx.cwd).match(/\\$\\$[A-Z0-9_]+(?::[A-Z])?\\$\\$/g) ?? []) {
      const value = obfuscator.deobfuscate(placeholder);
      if (value !== placeholder && ctx.cwd.includes(value)) names[placeholder] = value;
    }
  } catch {}
  const key = JSON.stringify(names);
  if (key === lastNames) return;
  lastNames = key;
  send({ t: "names", names });
}

// Sets Fast when the request carries a value, then reports it for the main session's model.
function answerFast(message) {
  let supported = false;
  let enabled = false;
  try {
    const session = main && omp?.AgentRegistry?.global().get(main.agent.id)?.session;
    if (session) {
      if (typeof message.enabled === "boolean") session.setFastMode(message.enabled);
      supported = session.isFastModeSupported() === true;
      enabled = session.isFastModeEnabled() === true;
    }
  } catch {}
  send({ t: "fast", id: message.id, supported, enabled });
}

// The entries omp's navigateTree treats as a user request (its isUserRequestEntry).
function isPrompt(entry) {
  if (entry.type === "message") return entry.message.role === "user";
  return (
    entry.type === "custom_message" &&
    entry.attribution === "user" &&
    ["skill-prompt", "collab-prompt", "btw-inject"].includes(entry.customType)
  );
}

// Names the prompt that opened the running turn, which is where a later rewind goes back to.
let lastPromptId;
function publishPrompt(ctx) {
  let first;
  let newest;
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (!isPrompt(entry)) continue;
    if (entry.id === lastPromptId) break;
    newest ??= entry.id;
    first = entry.id;
  }
  if (first === undefined) return;
  lastPromptId = newest;
  send({ t: "prompt", agent: who(ctx), id: first });
}

// Moves the session to just before a prompt, dropping it and everything after from the context.
// Every copy of this module hears the request; those of other sessions refuse without a reason.
async function rewind(message) {
  if (main?.sessionManager.getSessionId() !== message.session) {
    send({ t: "rewound", id: message.id, ok: false });
    return;
  }
  let ok = false;
  let error;
  try {
    const session = omp?.AgentRegistry?.global().get(main.agent.id)?.session;
    const manager = session?.sessionManager;
    if (!manager?.getBranch().some((entry) => entry.id === message.before)) {
      throw new Error("omp's conversation does not hold that message.");
    }
    const result = await session.navigateTree(message.before, { requireIdle: true });
    if (result.cancelled) throw new Error("omp cancelled the rewind.");
    // omp reopens a session at its last written entry, so the new position needs one.
    manager.appendCustomEntry("t3-rewind", { before: message.before });
    await manager.flush();
    lastPromptId = manager.getBranch().findLast(isPrompt)?.id;
    ok = true;
  } catch (cause) {
    error = String(cause?.message ?? cause);
  }
  send({ t: "rewound", id: message.id, ok, error });
}

function who(ctx) {
  const agent = ctx.agent;
  return { id: agent.id, parentId: agent.parentId ?? null, kind: agent.kind };
}

function text(value) {
  const content = value && value.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function clip(value) {
  return value.length > OUTPUT_LIMIT ? value.slice(0, OUTPUT_LIMIT) + "\\n[truncated]" : value;
}

function job(item) {
  return {
    id: item.id,
    type: item.type,
    status: item.status,
    label: item.label ?? "",
    endTime: item.endTime ?? null,
  };
}

let nextMessage = 0;

export default function t3Bridge(pi) {
  omp = pi.pi;
  connect();
  // The main agent's turn state: a job that ends while it is idle waits for the next prompt.
  let mainRunning = false;
  let idleSince = Date.now();

  pi.on("session_start", (_event, ctx) => {
    if (ctx.agent.kind === "sub") {
      children.set(ctx.agent.id, ctx);
      return;
    }
    if (ctx.agent.kind !== "main") return;
    main = ctx;
    lastPromptId = ctx.sessionManager.getBranch().findLast(isPrompt)?.id;
    publishNames(ctx);
    // omp reports no event when a background job settles, so watch the roster.
    let last = "";
    ctx.setInterval(() => {
      const snapshot = ctx.getAsyncJobSnapshot();
      if (!snapshot) return;
      const running = snapshot.running.map(job);
      const key = JSON.stringify(running);
      if (key === last) return;
      last = key;
      send({
        t: "jobs",
        agent: who(ctx),
        running,
        recent: snapshot.recent.map(job),
        idleSince: mainRunning ? null : idleSince,
      });
    }, 1000);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.agent.kind === "sub") children.delete(ctx.agent.id);
    // A forked or loaded session replaces the first one, which can close after it.
    if (ctx.agent.id === main?.agent.id) main = undefined;
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.agent.kind === "main") {
      mainRunning = true;
      // The prompt can name a saved secret, and the session can have moved to another folder.
      publishNames(ctx);
    }
    if (ctx.agent.kind === "sub") children.set(ctx.agent.id, ctx);
  });

  function publishUsage(ctx, message) {
    const context = ctx.getContextUsage();
    if (context?.tokens == null) return;
    const usage = ctx.sessionManager.getUsageStatistics();
    // message_end can run before omp appends this reply to its usage index.
    const leaf = ctx.sessionManager.getLeafEntry();
    const indexed = leaf?.message?.role === "assistant" && leaf.message.timestamp === message?.timestamp;
    const pendingCost = indexed ? 0 : message?.usage?.cost?.total ?? 0;
    const session = omp?.AgentRegistry?.global().get(ctx.agent.id)?.session;
    const tree = session?.getSubagentTreeSpend?.().cost ?? 0;
    // As in omp ACP, task results already include some of the subagent tree's spend.
    const children = usage.subagentCost ?? 0;
    const subagentAmount = Math.max(tree, children);
    const amount = Math.max(0, usage.cost - children) + subagentAmount + pendingCost;
    const split = message?.usage?.cttl;
    const minutes = split?.ephemeral1h > 0 ? 60 : split?.ephemeral5m > 0 ? 5 : 0;
    // A full cache hit has no split; use omp's own tier and catalog TTL.
    const promptCacheTtlMs = minutes ? minutes * 60000 : session?.getPromptCacheStatus?.()?.ttlMs;
    send({
      t: "usage",
      agent: who(ctx),
      usage: {
        usedTokens: context.tokens,
        maxTokens: context.contextWindow > 0 ? context.contextWindow : undefined,
        cost: amount > 0 ? { amount, currency: "USD", subagentAmount } : undefined,
        lastModelRequest: message?.model && Number.isFinite(message.timestamp)
          ? {
              model: message.model,
              startedAt: message.timestamp,
              promptCacheTtlMs: promptCacheTtlMs > 0 ? promptCacheTtlMs : undefined,
            }
          : undefined,
      },
    });
  }

  // ACP only sends usage when the entire prompt settles, possibly many tool rounds later.
  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    if (ctx.agent.kind === "main") {
      publishPrompt(ctx);
      return publishUsage(ctx, event.message);
    }
    if (ctx.agent.kind !== "sub") return;
    if (ctx.agent.parentId === main?.agent.id) publishUsage(ctx, event.message);
    const body = text(event.message);
    if (body.trim().length === 0) return;
    nextMessage += 1;
    send({ t: "message", agent: who(ctx), id: "m" + nextMessage, text: body });
  });

  pi.on("tool_execution_start", (event, ctx) => {
    if (ctx.agent.kind !== "sub") return;
    send({
      t: "tool",
      agent: who(ctx),
      phase: "start",
      id: event.toolCallId,
      name: event.toolName,
      title: event.intent ?? event.toolName,
      args: event.args,
    });
  });

  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx.agent.kind !== "sub") return;
    send({
      t: "tool",
      agent: who(ctx),
      phase: "end",
      id: event.toolCallId,
      name: event.toolName,
      output: clip(text(event.result)),
      isError: event.isError === true,
    });
  });

  pi.on("agent_end", (event, ctx) => {
    if (ctx.agent.kind === "main") {
      publishPrompt(ctx);
      mainRunning = false;
      idleSince = Date.now();
      return;
    }
    // A settle that waits on the child's own background jobs is a pause, not its end.
    if (ctx.agent.kind !== "sub" || event.willContinue === true) return;
    const last = [...event.messages].reverse().find((message) => message.role === "assistant");
    const status =
      last && last.stopReason === "aborted"
        ? "cancelled"
        : last && last.stopReason === "error"
          ? "failed"
          : "completed";
    const result = last ? text(last) || last.errorMessage || null : null;
    // A background child can finish after the main session's final reply.
    if (main && ctx.agent.parentId === main.agent.id) publishUsage(main);
    send({ t: "end", agent: who(ctx), status, result: result === null ? null : clip(result) });
  });
}
`;
