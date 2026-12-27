# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapter` adapters are only for non-ACP protocols.
- **Package boundaries.** Providers live in `packages/provider-<name>` (see
  [Pi](../../packages/provider-pi) as reference). Server code imports only
  `@t3tools/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP quota sources, are welcome.

A misleading permission guarantee in T3 is a T3 bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in T3. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **T3 MCP tools.** Inject the thread's authenticated MCP server so agents can reach T3 tools, and
  keep turns working if that server is unreachable.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand. Drive new
adapter tests through `@t3tools/provider-testing/adapterHarness`, wire every `ProviderAdapter`
into `@t3tools/provider-testing/adapterContract` for shared lifecycle and fault conformance, and
reuse `@t3tools/provider-acp/testing` (`makeAcpContractDriver`, `AcpScript`) across ACP flavors
instead of copying runtime stubs or JSON-RPC frame builders.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after T3's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session. A detached server the agent started, such as a dev server or a database, also ends with the
  provider process, and no provider reports it. Check for a listening one before any optional
  process replacement.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.

## oh-my-pi

Use `--mode rpc-ui` for threads: `rpc` alone has no tool UI for `ask`. A prompt acknowledgement
does not mean completion, except for a local command that explicitly reports `agentInvoked: false`.
Match `prompt_result` by id, including steers.

A turn ends when omp yields: every prompt has its `prompt_result` and no run is live. Do not wait for
`session_settled`, which background jobs hold back, and do not let a late one from an earlier turn end
a newer turn. Jobs and subagents that run on keep reporting to the turn that started them.

omp also starts runs without a prompt, for example when a job or a named service ends or another omp
instance writes to it. Each becomes a T3 turn through `ProviderContinuationRequests`: its frames wait
until that turn starts, and no prompt is sent. A user turn that starts first takes the run over, so
prompts always carry a `streamingBehavior`; omp refuses a plain one while it runs.

- **A steer is read when omp records it as a user message**, long before its `prompt_result`. Frames
  name no prompt there, and the text can be rewritten, so match in send order.
- **A goal or loop can start its next run before omp reports the result of the last prompt.** Once omp
  has read every prompt, a new run after a yield is a new turn, not more of the old one.
- **An abort only pauses a loop**, and omp then repeats whatever the user sends next, so Stop ends it.
- **omp pauses a goal it finds at its start, but not one in a session it switches to.** That one would
  go on at once, also in a fork, so T3 turns continuation on only after it has paused such a goal.
- **An abort leaves background jobs running**, and RPC has no command to end them. Stop also sends
  `/jobs kill all`, because T3's Stop ends the thread's background work. Neither that nor
  `/jobs kill <id>` tells the agent that a job is gone.
- **omp never says that a command started with `&` ended**, not even when it failed, and counts itself
  settled while one runs. T3's extension follows omp's own job list instead. That list is not a
  documented API; without it T3 shows no such command, so an omp update can make them disappear.
- **omp lets go of `&` commands without ending them** when it leaves a session or a subagent is
  stopped. Nothing can reach them afterwards, so T3 ends them first. Those of a subagent that failed
  are lost.
- **`switch_session` reports success for a missing file** and opens an empty session. Check the file
  first. omp writes it with the first reply, so an earlier thread has a valid path and no file.
- **One process at a time writes a session.** Another that opens it goes on in a full copy without
  an error, so check `get_session_lease` first. Only the `--fork` start option copies a held session.
- **omp saves a move of the session's head only with its next entry.** A rewind without one is undone
  by a crash.
- **The RPC `compact` command blocks the command queue**, Stop included. Send `/compact` as a prompt.
- **Abort a running turn before closing omp.** Killed inside a tool call, it saves half a turn, and
  the next request can fail with a 400.
- **omp runs MCP tools inside its bash**, which goes on without a slow answer after a minute and later
  ends the call. A tool that waits for the user must be one of T3's extension tools. While it waits,
  omp still refreshes its prompt cache with model requests unless the extension stops that.
- **omp leaves plan mode whenever it opens a transcript**, without a frame that says so. The saved
  thread remembers a `/plan` the user typed, and a turn starts only once omp is back in plan mode.
  Plan mode that T3 turned on for the thread's own mode is not saved: that mode asks for it again.
- **A plan file holds the real values of hidden secrets**, and so does the title of its approval.
  Only omp's own filter can hide them, so T3's extension reads the plan.
- **omp hides values that match a secret**, also when that is the project's folder name. Codes that
  stand for a part of the thread's path are put back where frames enter. Never restore any other:
  T3 stores and syncs what it shows.
- **A process started without tools loads no extensions**, so a check misses the skills and commands
  they bring. Only a real session knows them all.

The server also lists `acpRegistry_omp`, the instance that ran omp over ACP, as switched off and
superseded by `omp`. It is computed, never saved, and exists only so that old threads keep their name
and go on. Those threads store omp's session id where native ones store the session file.
Server code that checks or runs a saved instance id must resolve it with `currentProviderInstanceId`
first: the old id itself is always off, so a schedule or agent that names it would be refused.
`supersededBy` is explicit because switching accounts on its own would be wrong for other providers:
two instances that share history can still bill different accounts. An ACP Registry instance the user
configured stays separate, and its threads move to `omp` with T3's history.
