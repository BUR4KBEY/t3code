# ACP providers

T3 Code can run any coding agent from the official [ACP Registry](https://agentclientprotocol.com/get-started/registry) or any local ACP-compatible command. Enable built-in providers such as Codex, Claude, Grok Build, OpenCode, Pi, and Antigravity directly in **Settings → Providers**.

T3 Code negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## Add an agent

- **From the ACP Registry**: Open **Settings → Providers → Add provider → Show more**, search for an agent compatible with your server, click **Add**, and complete sign-in. Registry agents are third-party code—review an agent's source and license before adding it.
- **Local ACP command**: Under **Show more → Local ACP command**, enter the executable path/name, literal arguments (one per row—no shell expansion; e.g., `dsh` with `--profile` and `acp`), and a display name.

## Installation and updates

Registry agents run on your T3 Code server (including when accessed remotely) and install under `<t3-home>/tools/<agent-id>/<version>/` with SHA-256 verification when provided. T3 Code checks for Registry updates in the background and installs them on the next provider refresh. Set **Executable override** to use your own local binary instead.

## Sign in

Open the agent's account section in **Settings → Providers** and click **Sign in** (choose an auth method if multiple are offered).

- **Browser sign-in**: Opens the auth URL on your device while the agent runs on the server.
- **Terminal sign-in**: Runs in an in-app terminal on the server (or uses a response field on mobile).
- **API keys**: Add required variables in the instance's **Environment** settings.

Credentials stay in the agent's own store; changing a shared login stops running threads for that agent on the server while keeping history.

## Models, commands, and native sessions

- **Models & options**: Reported automatically by the agent in the model picker. Add unlisted model IDs under **Custom models**.
- **Commands & skills**: Agent slash commands appear under **Provider** in `/`; `$`-prefixed commands appear in the `$` skill menu.
- **Native sessions**: When supported by the agent, expand its provider card, choose a project, and select **List sessions** to import existing sessions into T3 Code threads.
- **Text generation**: Select an ACP model in **Settings → Threads → Text generation model** to generate titles, commit messages, and PR descriptions.

## Permissions and terminals

Registry agents enforce their own sandbox and approval rules (switchable via their mode picker in model options). When an agent asks for approval, T3 Code answers according to the thread's [permission mode](./permission-modes.md):

- **Supervised**: Shows approval requests in chat.
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

File reads and searches never wait for approval. Devin runs commands in T3 Code terminals; other agents run their own terminals and report output/exit status.

## omp

Add omp as a local command: executable `omp` (or a wrapper whose name starts with `omp-`) with the
argument `acp`. T3 Code loads a small extension into omp, so omp's `task` subagents get their own
cards and read-only child threads with live transcripts. **Stop** cancels a running subagent, and
stopping the parent turn also cancels the subagents it still has running.

omp's background jobs (`bash`, `eval`, or a `task` it did not wait for) appear under background
work, and the thread stays **Working** until they finish. omp does not resume on its own when a job
ends after its turn, so T3 Code sends it a short follow-up message to read the result. Rarely that
follow-up arrives after omp already read the result and produces a short turn with nothing new.
Stopping a subagent also ends the background commands it started. Stopping the parent does not end
the main agent's own `bash` or `eval` jobs. Services
started with a name keep running without holding the thread. If the extension cannot load, cards
still appear from what omp reports over ACP, without transcripts or **Stop**.

When a provider request fails and omp retries it, the thread shows the error, the attempt number, and
the wait. It also shows when omp compacts the conversation on its own.

omp can keep secrets such as API keys. Type `@s:` in a message to pick one: omp can use the value, but
it does not appear in the chat and the model does not see it. If you paste something that looks like a
known kind of key into a message, T3 Code offers to save it as a secret first. Manage saved secrets in
**Settings -> Providers -> OMP -> Secrets**. This needs omp's `secrets.enabled` setting to be on or
`auto`, its default.

omp's skills are in the `$` menu. For models with a faster paid tier, **Fast Mode** is next to the
thinking level; it is off until you turn it on for a thread. Use it instead of `/fast`, which T3 Code
can override.

## Token usage

T3 Code records per-turn token usage from any ACP agent that returns standard `PromptResponse.usage` counters (leaving turns as unavailable when an agent omits `usage`). Older agents that report cumulative session totals instead of per-turn counters can inflate recorded turn totals until fixed upstream.

## Checkpoints

Checkpoint rollback restores workspace files as usual. omp goes back to that point in its own session and keeps its real context, and you can fork an omp thread from an older message the same way. Messages sent before this version of T3 Code cannot be rewound to.

Other ACP agents cannot rewind their own conversation, so their next turn starts a fresh session with the kept conversation history. omp does the same when it cannot rewind.
