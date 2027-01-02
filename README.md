# T3 Code (BUR4KBEY fork)

A personal fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) for controlling coding agents on desktop, web, and Android. This fork does not support iOS.

For what T3 Code is, how to use it, and the official downloads, read the [upstream README](https://github.com/pingdotgg/t3code#readme). This file only covers how the fork differs.

The fork follows upstream nightly releases. Nightly update PRs bring the upstream tag into the fork and pin the Arch package to the matching AppImage. Use a merge commit for these PRs: the package checks that the tag is an ancestor of `main`.

## What the fork adds

### devenv indicator

When the agent process runs inside a [devenv](https://devenv.sh) shell, T3 shows it in three places:

- the thread header: the devenv logo and `DEVSHELL_NAME`
- the sidebar row: the devenv logo next to the provider icon
- the thread hover card: `devenv · DEVSHELL_NAME`, or `devenv` when the shell sets no name

The server reads `DEVENV_ROOT` and `DEVSHELL_NAME` from `/proc/<pid>/environ` of the agent process at the start of every turn. That is the environment the agent was started with, not something derived from the project folder, so the indicator only appears when the launcher really entered the shell. If the launcher fails, the indicator disappears on the next turn. Linux only; on other systems it never shows.

The agent has to be started inside the shell. For omp, the package installs [`omp-devenv`](./packaging/fork/omp-devenv) to `/usr/bin`; set the native oh-my-pi provider's command to `omp-devenv` without an `acp` argument (Settings → Providers → oh-my-pi). In a project with `devenv.nix` or `devenv.yaml` it runs omp inside `devenv shell`. In a linked git worktree it uses the main checkout's devenv, or the worktree's own when the main checkout has no devenv files. Anywhere else it runs plain omp. `OMP_DEVENV_DEBUG=1` logs its decisions to `~/.local/state/omp-devenv/debug.log`.

A different wrapper works too, as long as it keeps stdout clean: RPC and ACP clients end the session on the first line that isn't JSON, and devenv `enterShell` hooks print to stdout. `omp-devenv` sends their output to stderr.

Existing threads pick up the indicator on their next message.

### Native oh-my-pi

In **Settings → Providers**, enable **oh-my-pi** and select it for a new thread. T3 starts `omp` directly. Use the command field for an executable or wrapper, and launch arguments for options such as `--profile work`. Don't add `acp` or `--mode`.

To use several omp profiles, add one oh-my-pi provider per profile: **Settings → Providers → Add provider → oh-my-pi**, then set its launch arguments to `--profile <name>` on the provider's page. Each has its own sign-ins, settings, secrets, usage and sessions. A new profile starts empty. Keep `--profile` in the launch arguments and not inside a wrapper script, or T3 looks for accounts, usage and past sessions in the default profile. To tell the providers apart, give each its own icon under **Appearance**.

Threads from when the fork ran omp over ACP, as the `acpRegistry_omp` instance, keep their history, name and icon after that instance is removed. Send a message in one and it continues in native omp, on the same model. omp reopens its own session. If omp no longer has that session, T3 starts a new one with the thread's history. This needs the default `omp` instance to be on, because another omp instance can have a profile with its own sessions. It takes over nothing while your settings still have an `acpRegistry_omp` of their own. The entry is `RETIRED_OMP_INSTANCE_ID` in [`ProviderInstanceRegistryHydration.ts`](./apps/server/src/provider/ProviderInstanceRegistryHydration.ts).

omp added as a local ACP command works like any other ACP agent. The sections below are about native omp.

To sign in, open the provider's page and choose **Sign in**, then a model provider. omp has more providers than the menu shows: **Another provider** finds the rest by name. If you use T3 from another computer or a phone, the browser can end on a `localhost` page that doesn't load. Paste that page's full address into T3 to finish. API keys go into the masked field on the same page, never into a chat. A few sign-ins, such as GitHub Copilot, only work in a terminal, and T3 shows the command to run there. Signing in to another provider keeps the ones you have, and running threads continue.

Accounts and API keys saved in omp are at the top of the same menu. Pick one to sign in to its provider again, or use **Remove account** to delete just that one. omp's terminal loses it too, and running threads aren't stopped. There is no button that removes them all. A key that comes from an environment variable or a config file isn't listed, so remove it there.

Models that can run faster or cheaper have a **Speed** choice in the model picker. **Fast** costs more. **Slow** costs less, but replies take longer. It is there for OpenAI and Gemini models, where it lasts for that thread only. `/fast` and `/slow` typed in the chat move the picker too. Claude has no Slow in the picker, because omp keeps it as one setting for all your sessions: `/slow on` lets Claude go on at low priority after your session limit, and `/slow off` stops that everywhere. The thread shows when a Claude limit is reached and how omp goes on.

To plan before any file changes, send `/plan` with your task, or `/plan on` and then your messages. omp's plan appears as a card with **Approve and execute** and **Refine plan** below it. Approving starts the work right away. To change the plan, type your feedback while it waits, or choose **Refine plan** and write it afterwards. Plan mode stays on, also after a restart or in a fork, until you approve a plan or send `/plan off`. When an agent or a schedule starts a thread in plan mode, the thread stops at the plan, and your next message on web or desktop starts the work. omp refuses plan mode while a goal is set or when `plan.enabled` is off.

Supervised uses omp's `always-ask` mode. Auto-accept edits uses `write`, which also approves MCP calls. Full access uses `yolo`. Your omp approval rules still apply. Approving a `task` lets its children work without further prompts. Approving `tool_call` for the session covers all T3 tools it dispatches.

### Pick the subscription a thread uses

When omp reaches Claude and ChatGPT through CLIProxyAPI, the hub normally decides which of your subscriptions answers. A thread can now pick one with the **Account** dropdown beside the model in the composer, which then shows the picked account's name. On phones it is with the model's options. Claude models list your Claude accounts, GPT models your Codex accounts.

**Default** is always selected in a new thread and changes nothing about the requests. A picked account applies at once, also while omp works, and covers the thread's subagents on the same provider, the running ones included. Only subagents that started on **Default** finish on it. It stays with the thread and its forks, also when you change to another model or another omp provider that the account serves. Change from Claude to GPT and back, and the thread returns to the Claude account it had. Agents and threads that it starts use the same account on every model the account serves, unless you ask for another one: "delegate this to Sonnet on my me@example.com account".

- A picked account is never swapped for another one. When it reaches its limit, the thread stops like on any usage limit; choose another account or **Default** and send a message to go on. For a limit that resets within minutes omp waits instead, and picking another account or model sends the waiting request again at once.
- Accounts share no prompt cache, so the first reply after a change reads the whole conversation again and uses more of the new account's limit.
- Subagents on the other provider, and the titles and commit messages T3 writes, use the default.
- **OMP default** has no Account choice. Pick a named model first.

The choice shows up when the hub is connected under **Settings → Providers → Usage sources** with two or more accounts for the model, and omp's `baseUrl` for that provider is not the vendor's own. It needs [Prox](https://github.com/BUR4KBEY/prox), the CLIProxyAPI build that reads the `X-Prox-Account` header; plain CLIProxyAPI ignores the header and keeps choosing by itself. A gateway in between has to pass the header on. GoModel does on its `/p/...` routes.

### omp usage history

Select **1 year** in [Usage](./docs/user/usage.md) to see daily token counts and costs over the last 365 days. The server now keeps a year of scanned usage by default, compressing the history and saving older transcript times at lower resolution. Existing retention settings still apply.

Enable **Session** in **Settings → Appearance → Thread details** on web or desktop to see context, session cost and the cache window together. With omp, the card updates after each model reply, even while tools are running, and the cache window uses omp’s own cache lifetime for the model and your retention setting. Cost is the provider’s session total, not subscription credits. When no cache timing is reported, `~` marks an estimate from the last model output: five minutes for Claude or 30 minutes for GPT-6.3 Astra. Reuse isn’t guaranteed.

**Session cost** shows the main agent’s cost followed by subagent spend in parentheses, rounded down to cents. This includes delegated threads and their nested subagents in the same currency without counting provider-native work twice. Older sessions may lack a breakdown.

For totals across threads, the fork adds an `omp` usage provider that reads omp's session files from `~/.omp/agent/sessions`. Each assistant message in those files records its tokens and `cost.total`, so the cost on Usage is omp's own number, not an estimate.

omp writes the same JSONL format as Pi, so the reader is Pi's reader (`packages/provider-pi/src/server/usage.ts`) with a different default directory. omp also honors `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`. If those point omp and Pi at one directory, the sessions count once, under Pi. Native omp instances use the dedicated `omp` driver.

Upstream reads an agent's history only for instances you allow under [usage access](./docs/user/usage.md), so allow the native oh-my-pi instance there. An ACP Registry instance is read only when its command is named `omp` or `omp-*`. Threads of the removed `acpRegistry_omp` instance count under omp, once.

Hiding omp on web or desktop leaves other agents' limits visible. Subscription limits for native omp come from `omp usage`, with separate bars for each account omp is signed in to; accounts behind a proxy or an API key report none.

Upstream status (checked 2026-11-01): no issue, PR, or discussion covers omp usage. The closest are discussions [#27535](https://github.com/pingdotgg/t3code/discussions/27535) (Devin history through the ACP Registry) and [#24407](https://github.com/pingdotgg/t3code/discussions/24407) (Usage for ACP Registry agents in general). Upstream treats a new Usage source as a feature that needs an approved Ideas discussion before a PR. It closed [#26728](https://github.com/pingdotgg/t3code/pull/26728) (ACP plan limits in Usage) on those grounds, and it has closed every omp provider PR (#8985, #10893, and others) because omp is not a supported provider. Propose the general ACP Registry approach in an Ideas discussion before sending this upstream.

### Wrapped costs and Instagram Stories

[Wrapped](./docs/user/usage.md#see-your-year-in-wrapped) shows the last 365 days of estimated API costs from Usage, the three most expensive public models, processed tokens and estimated cache savings. The final card includes the same breakdown. Turn off **Show costs** to hide it, or choose **Portrait** for a 1080 × 1920 Instagram Story.

### Usage limits for agents

Upstream shows subscription limits only to clients (Usage → Limits, `/usage-limits`, the thread details card). The fork adds a read-only MCP tool, `t3_usage_limits`, so agents running in T3 can check them too, for example before starting a long job or picking where to delegate.

It returns the same pooled per-account report as Usage → Limits: provider accounts and CLIProxyAPI hub accounts, each with `checkedAt` (when its limits were last read), its windows (`label`, `usedPercent`, `resetsAt`), and an `unavailable` reason when there is one. Hub errors come back in `notices`. `driver` narrows the result to one provider type, such as `codex`. `environmentId` reads a linked machine's limits.

By default it returns the saved snapshot. `refresh: true` re-checks every provider and hub first, at most once a minute per environment; a call inside that minute gets the saved data with `refreshed: false`. The result never includes hub URLs, management keys, emails, workspace ids, or reset credit ids. Hub account labels are built from the hub's auth file names, which often contain the login email, exactly as the UI shows them.

The tool lives in `apps/server/src/mcp/toolkits/environment/`, next to `t3_environment_read`, with the same access rules; it is also on Claude's read-only tool allowlist. It reuses the UI's normalizer through `collectDriverUsageLimits` in `packages/shared/src/usageLimits.ts`. Adding it raises `mcpToolListJsonBytes` in `apps/server/src/provider/agentContextBudget.json`; after a rebase that changes tool text, rerun `apps/server/src/provider/AgentContextBudget.test.ts` and copy the measured value.

### Pause agents at a usage threshold

Upstream reacts only when a limit is already hit (auto-resume and snooze after a usage-limit failure). In the fork that also covers omp: T3 reads the `retry-after-ms` in a provider's 429 as the reset time, so the thread is snoozed and resumed like any other usage-limit failure. The fork can stop agents earlier, so some usage is left for your own work. Turn on **Pause agents at a usage threshold** in Settings → Threads → Usage limits, on web or mobile. It is off by default and set separately on each server. The threshold is the percent of usage left, 20% by default. You can also pick which windows count (session, weekly, monthly, other), whether a provider's accounts are pooled or counted one by one, and which providers and accounts to watch. Nothing picked means all.

When a watched window drops from above the threshold to it, the server stops every agent then running on that provider, delegated agents included, and holds their queued messages. This happens once per window: anything you start afterwards runs freely, and it can fire again only after the window resets above the threshold. When the window resets, each stopped thread is continued the way **Resume** would, and its queue is released. A banner in the thread says when it continues and offers **Don't continue automatically**; **Resume** continues it early.

Forking a paused thread or starting a side chat leaves the scheduled continuation on the original thread only.

**Decide with → Script** replaces those settings with your own JavaScript function body. Each scheduler tick it gets `usage` (one entry per account window, unpooled, with the CLIProxyAPI `priority` for hub accounts), `runs` (live runs with thread title, project, provider, model, delegated or not, running minutes), `now` and a `state` object kept in memory until restart or the script changes, and returns runs to stop, optionally as `{ runId, resumeAt, message }`. Without `resumeAt` a run continues at its provider's tightest window reset. `setPriority(accountId, n)` changes a hub account's routing priority through `PATCH /v0/management/auth-files/fields` (only when it differs, retried at most every 75 s on failure), so a script can move traffic between accounts without stopping agents. `checkAgainIn(seconds)` makes the server re-read the hubs sooner than the provider refresh interval, never more often than every 75 s, because Anthropic's usage endpoint answers 429 when polled hard. It runs in a fresh `node:vm` context with only JSON strings passed in and out, eval disabled, and a 200 ms timeout; errors are logged once per distinct message and stop nothing. Switching to Script fills in an example the first time. Runner: [`usagePauseScript.ts`](./apps/server/src/orchestration-v2/usagePauseScript.ts).

Behavior worth knowing:

- A window that is already below the threshold when the server starts, or when you turn the setting on, does not fire. The above/below state lives in memory, so a crossing that happens while the server is down is missed.
- CLIProxyAPI rotates accounts, so T3 cannot tell which account a thread uses. A crossing stops every thread on that provider, even in per-account mode.
- An agent whose own provider reports no usage, such as omp or another ACP agent, counts against the provider its model id names: `anthropic/…` against Claude, `openai/…` against Codex. A model id without that prefix is never stopped by the settings; use a script for those.
- With no known reset time the thread is not continued automatically; its stop message says to continue by hand.
- Agents can read the setting through `t3_environment_read` but cannot change it. It was left out of `t3_environment_preferences_update` to keep `mcpToolListJsonBytes` unchanged.

The worker is [`UsageThresholdPauseWorker.ts`](./apps/server/src/orchestration-v2/UsageThresholdPauseWorker.ts), on the existing scheduler tick. It reads usage through `collectDriverUsageLimits`, records `usagePause: { runId, resumeAt }` on the thread, and uses the existing `thread.stop`, manual continuation and `queue.resume` commands. Shared changes outside it: the `usageThresholdPause` setting and the thread's `usagePause` field in `packages/contracts`, two projection queries in `ProjectionStore.ts`, and `mayStartSubagentFollowup` in `Orchestrator.ts` now accepting manual continuations, so a resumed delegated agent still reports back to its parent.

### omp `ask` cards

omp's `ask` tool sends an HTML form, one `<fieldset>` per question. [`askForm.ts`](./packages/provider-omp/src/server/askForm.ts) shows each legend as the question, numbers the questions, and uses the form's intro text as the header when there is one.

A text or number input's `placeholder` shows as the grey placeholder of the answer box, not as the question, and its `value` opens as the answer (for any ACP agent, when the value is valid). A checkbox group with an "Other" box is one step: the typed text is sent beside the checked boxes, and the server splits it back into the `<id>__other` field. That rides on a fork-only question flag, `customAnswerWithSelections`, so Claude, Codex and other multi-selects keep replacing the checked boxes with typed text.

### omp subagents and background jobs

- every child of a `task` call gets its own subagent card with live status, prompt, name, model and result, and a read-only child thread that streams its messages and tool calls
- **Stop** on a running omp subagent cancels it, and **Stop** on the thread also ends its other subagents and background jobs
- async `bash` and `eval` jobs appear under background work. The turn ends when omp has replied, so a new message starts at once; T3 does not close an idle omp while jobs run
- when a job finishes after omp's turn ended, omp goes on by itself with the result, as a new run in the thread
- a command the agent starts with `&` appears there too, with its own **Stop**, and the thread stays on Waiting until it ends. omp doesn't go on when one ends, so the thread is then simply done. A subagent's `&` command ends when you stop the subagent, and moves to the thread when the subagent finishes first

`bash` services started with a name (`name`/`ready`) are not jobs, so they never hold the thread. Subagents carry an optional `stoppable` flag that the web, mobile and server Stop checks accept next to Claude.

A thread waits for omp's jobs and `&` commands by itself, so agents don't have to ask for it. With `t3_background_wait` they can change that for one job: `waiting: false` when the thread shouldn't wait for it, such as a dev server, and `needsUserAction: true` when only you can finish it, such as a sign-in. The job keeps running either way.

### Steering omp without stopping its work

A message sent while omp works goes into the running turn. omp keeps its command running and reads the message at its next step.

### omp retries, compactions, Fast mode and skills

A long provider retry must not look like a hang, so the thread shows omp's retries and automatic compactions. omp also gets a **Fast Mode** switch, and its skills are in the `$` menu.

- **Retries**: the thread shows the provider's error, the attempt out of omp's maximum, and the wait before the next one.
- **Compactions**: a compaction that replaces the conversation history gets the same row as in other providers. omp's lighter passes that only trim old tool output (`shake`, `spotlight`, `smolscan`) get no row.
- **Fast Mode**: the switch next to the thinking level sets omp's priority service tier for that thread, for models that have one. It starts off in every thread.
- **Skills**: `$name` anywhere in a message runs the skill, sent to omp as `/skill:name`. Namespaced skills (`team/name`) stay in the `/` menu.

### omp rewind, forks, T3 actions and provider outages

- **Rewind**: **Edit from here** moves omp's own session back to that message, so it keeps its real context.
- **Fork from an older message**: works the same way. omp copies its session, and T3 rewinds the copy.
- **T3 actions**: omp calls T3's tools through its shell. Those rows now say what they do ("Read pull request #45") instead of showing the command. A script that mostly does other work, or that failed, keeps its command.
- **Less clutter**: successful `todo` calls get no row, because the thread already shows the task list. Neither do `wait` calls, unless the wait returned a finished job's result.
- **Provider outages**: when omp gives up because its provider is down (502, 503, 504, 529, "server is overloaded", or a reply that broke off), T3 sends "Continue where you left off." after 3 minutes, then waits 10, 30, 60 and 120 minutes between further tries. After the fifth failed try the thread shows that T3 stopped. Refusals, unknown models and threads you stopped are left alone. It is on by default: **Settings → Threads → Continue after provider outages**.

### omp saved secrets

omp keeps named secrets (`omp secrets`), and `@s:name` in a prompt lets it use one while the model sees only a stand-in. The fork brings that to T3:

- **Pick**: `@s:` in the composer lists saved names on web, desktop and Android.
- **Paste protection**: pasting a known kind of credential (GitHub, OpenAI, Anthropic, AWS, Slack, npm, Stripe and similar keys, JWTs, private keys, connection URLs with a password) asks whether to save it before the draft stores it. Save, keep it as text, or cancel. omp's terminal also catches random-looking strings; T3 does not, to avoid stopping commit ids.
- **Manage**: add, list and remove in Settings -> Providers -> OMP -> Secrets.
- **Lifetime and scope**: choose no time limit, 1 hour, or 24 hours. In chat, you can also restrict any of these to the current thread. See [temporary secrets](./docs/user/secrets.md#temporary-omp-secrets) for when access ends.

Upstream has its own key handling (`/secret`, and pasted keys that become chips you secure before sending). It stores keys in private files on the server, not in omp. In an omp thread the fork's dialog comes first; upstream's chips cover other providers and the key types only upstream knows. A key pasted on its own while an agent's secret request is open answers that request.

T3 passes the value to `omp secrets` on stdin and keeps only names and lifetime details for temporary secrets. The value crosses T3's connection once, when you save it. `@s:` works in messages, not in answers to omp's questions, and not with `secrets.enabled: off`. Saving and removing need the "manage providers" permission. On phones, a paste large enough to become an attachment is not checked, and removing a secret is done on web or desktop.

### omp hidden folder names

With `secrets.enabled: on`, omp swaps every secret value for a placeholder such as `$$7SYDKS32RNG1:L$$` before the model sees it, and its terminal swaps the value back when it draws. Other clients get the placeholder. omp treats the value of any environment variable that looks like a credential, and any password inside a connection URL, as a secret. So a project whose dev password is its own name lost its folder name in every path, which broke file links.

T3's omp extension finds which placeholders stand for part of the thread's own folder path, and T3 puts only those names back, in messages, tool rows, approvals, questions and subagent threads. T3 already shows that path. Any other value stays a placeholder, because T3 stores what it shows and syncs it to your other devices. Messages from before this change keep their placeholders.

### Cite text in Markdown files

Upstream lets you cite only assistant responses: select text, choose **Cite**, add a comment, and edit it later from the chip's pencil. The fork brings the same flow to Markdown files shown as rendered Markdown in the Files panel (web and desktop). Selecting text there shows **Cite**; it adds a file comment chip for the source lines behind the selection and opens the comment box at the quote. Cancel takes the citation back out, clicking away keeps what you typed, and the chip's pencil edits the comment until you send. The agent gets the file path, the line range, those lines and your comment.

Behavior worth knowing:

- Repeated headings and formatted text cite their own lines. On the first selection, T3 renders a private copy of the file with [source offsets](./apps/web/src/markdown/offsetMarks.ts) to locate text that looks different in the source. Where punctuation alone leaves several possible lines, the citation can cover that range. **Cite** stays hidden when a selection can't be located, including in footnotes.
- Files too large for the normal rendered view, attached Markdown files, and the source view get no **Cite**. The source view keeps upstream's line comments.
- Mobile has no file comments, so it has no Markdown citations either.

Shared changes outside the new files: the chat citation comment editor takes its comment and dictation owner instead of a whole assistant citation, `addReviewComment` takes `focusComposer: false` so the comment box keeps focus, and the composer chip for a review comment whose `sectionId` starts with `markdown-quote:` gets the pencil.

### Pages published through an unrecognized call

T3 shows an `html_render` page only from a tool item it recognizes as that call. An ACP agent without native T3 tools uses the terminal fallback (`acp-mcp-call`), and T3 recognizes that only by the command text, so a wrapped call (for example inside a shell function) published the page but left it hidden as command output. The fork shows every page published during a turn that no tool item claimed when the turn ends, in the thread where it was published, so a page appears however the agent called the tool.

Behavior worth knowing:

- Such a page appears after the agent's reply, not where the call ran.
- It covers every ACP agent (ACP Registry agents, fx, Grok, Kiro, Antigravity) and native omp. Codex, Claude and OpenCode call T3's tools natively and never had the gap.
- `send_to_user` through an unrecognized call is still not shown.

The change is `takeHtmlRenders` in [`McpProviderSessions.ts`](./packages/provider-core/src/server/McpProviderSessions.ts) and the turn-end step in `finalizeTurn` in [`adapter.ts`](./packages/provider-acp/src/server/adapter.ts).

### Browser tabs while the desktop window is hidden

On Linux with Wayland, the desktop app draws the Browser tabs that other devices watch. When its window was on another workspace, the session was locked, or the monitors were off, the tab stopped drawing: a remote browser showed an empty page and agents could not take screenshots. The fork carries upstream [#65108](https://github.com/pingdotgg/t3code/pull/65108), which keeps the window drawing while a tab is streamed, captured or recorded.

The whole window draws during that time, so expect extra CPU use for a page that changes constantly. XWayland is not covered. Drop the commit when a nightly includes the upstream PR.

### GitHub access from repopass

[repopass](https://github.com/BUR4KBEY/repopass) gives access to one repository at a time, so no machine holds a GitHub login. Set `REPOPASS_URL` and `REPOPASS_KEY_FILE` for the T3 server, and its own GitHub features use it for github.com instead of `gh`, `GH_TOKEN` and the app sign-in. A token saved in Settings still wins. Without the two variables nothing changes.

- Lists and pages use one token for each account, which reads the repositories on the machine's list. T3 keeps these tokens in memory only. Other repositories are read with a token for public data.
- Each change, such as a merge, a comment, a review or a new pull request, asks for its own pass. If you have to approve it first, the error says so, with the title of the request. Approve it and try again.
- Agents never get a token from T3. They ask repopass themselves, as their own thread.
- When repopass is gone, lists work until their tokens end and then keep what they showed. T3 asks again once a minute.
- Creating a repository and starring one don't work from T3 then, because no pass allows them. Use `repopass request create-repo`.

#### Answer the questions of repopass in the app

The desktop app and the Android apps can answer what agents ask repopass. Make an owner token for each device on the settings page of repopass. Enter it with the address in **Settings → Source control & issues → repopass** on desktop, or in **Settings → repopass** on the phone. Then pick which machine of your list each environment is, and confirm the list of its projects and their repositories.

- **Questions:** each one shows in the thread that asks and, for a worker, also in the thread you started. The same settings page lists all of them. Text that an agent wrote is plain text, and hidden characters show as their code, such as `[U+202E]`. A dangerous call has no quick button: you confirm first that you read the exact call.
- **The project's own repository:** when you send a message in an app, it tells repopass which repository the thread's project has, so that the agents of this thread don't have to ask for it. Messages from agents, from `t3 thread send` and from scheduled tasks don't do this. If an environment names another repository than the one you confirmed, the app asks you first and sends nothing before your answer. It asks the same when one of the last 500 threads that you wrote in on this device now belongs to another repository, because an agent could have moved its thread. A thread that the device doesn't know yet counts as it is.
- **What stays open:** the T3 server says which job a thread belongs to. An agent that changes the server's data can make it name a wrong one. So an agent can still act as another job that you started on this machine, with the repositories of that job.
- **The token:** it stays in the secure storage of the device and goes only to repopass, never to a T3 server. The desktop app refuses to keep it on a Linux system without a keyring. After you used a [custom frontend](./docs/user/custom-frontends.md), the desktop app answers no questions until you start it again.
- **The web version** has no token and no buttons, because an agent could change the server that it comes from. It says that a question waits and links to repopass.
- **While the apps are closed,** repopass tells you about questions with its own notifications.
- **Addresses:** use `https`. Android trusts a certificate of your own authority once you installed the authority on the phone. A reverse proxy in front of repopass must pass on `%2F` in a path.

### The thread an agent works for

Agents get `T3CODE_ROOT_THREAD_ID` and `T3CODE_ROOT_THREAD_TITLE` next to `T3CODE_THREAD_ID`, so that a tool such as repopass can treat all threads of one job as a group. The root is the thread you started: T3 follows subagents, forks and the threads that agents launched, also from a linked environment. The ID is `<environmentId>/<threadId>`. The title is the one from the start of the session. A run of a scheduled task is its own root, and so is a thread that an agent launched before T3 recorded who launched it. Such a run, and everything it starts on the same machine, also gets `T3CODE_SCHEDULED_TASK_ID`, which stays the same from run to run.

### Images an agent checked and then deleted

Agents often render a screenshot, look at it and delete it. Upstream then shows an "Image unavailable" tile for each one below the agent's steps. The fork leaves those tiles out, because the image was a step of the work and not a result.

- An image whose file still exists is shown as before, so a screenshot can appear while the agent works and disappear when it deletes the file.
- "Image unavailable" still appears for a missing image in the agent's reply, and in a step you expand yourself.
- Nothing is copied or stored.

## Fork CI and releases

Only tags matching `v*-burak.*` trigger builds of the x64 Linux AppImage, Apple Silicon macOS DMG and arm64 Android APK. The APK in the workflow artifacts uses a test signature. If you installed it, uninstall it before installing the signed release APK.

The Android fork runs without an Expo project ID, so automatic crash reporting is unavailable. You can still copy error details from a failed screen for a bug report.

To publish all three as an unofficial GitHub prerelease, push a tag from your fork's `main`. The release waits for every build and includes `SHA256SUMS`. The APK installs separately as `com.bur4kbey.t3code` and uses no upstream Expo update feed.

- Use `v<upstream version>-burak.<n>`. Increment `n` by one for each release and reset it to `1` when the upstream version changes (for example, `v0.1.16-burak.3` → `v0.1.17-burak.1`). Never reuse a tag or move it to another commit.
- The APK `versionName` is the tag without the leading `v`. CI checks the built APK and stops the release on a mismatch.
- Android requires an increasing `versionCode` for upgrades. It comes from `GITHUB_RUN_NUMBER`, which counts runs per workflow file. Renaming or recreating `fork-builds.yml` can restart the count at `1`. Before releasing from a reset counter, add a fixed offset above the last shipped `versionCode` to the run number in `apps/mobile/app.config.ts`, or Android will reject the update.
- Always sign with the same `fork-release` keystore (`FORK_ANDROID_KEYSTORE_BASE64`). A different key forces users to uninstall before reinstalling, which wipes app data.
- After the release is published, run `./packaging/nix/update-release.sh <tag>` and commit the updated `packaging/nix/t3-server.nix` to `main` as `chore(nix): point t3-server at <tag>`. The hash comes from the published AppImage, so this can't be part of the tagged commit.
- Then run `./packaging/homebrew/update-cask.sh <tag> <path to your BUR4KBEY/homebrew checkout>`, and commit and push the cask it writes in that repository.

Before the first tag, create or reuse a PKCS#12 keystore with alias `fork-release`:

```sh
keytool -genkeypair -storetype PKCS12 -keystore fork-release.p12 -alias fork-release \
  -keyalg RSA -keysize 3072 -validity 10000
base64 -w0 fork-release.p12 | gh secret set FORK_ANDROID_KEYSTORE_BASE64 -R BUR4KBEY/t3code
gh secret set FORK_ANDROID_KEYSTORE_PASSWORD -R BUR4KBEY/t3code
```

Keep the keystore and password backed up privately. Releases are manual downloads, not Google Play, Expo OTA, or desktop auto-updates.

## Installing on macOS

Apple Silicon only. The app is not notarized, so macOS blocks a downloaded copy until you remove its quarantine flag. Updates are manual.

It has the same name and app ID as the official stable app, so the two can't be installed side by side in `/Applications`.

With Homebrew, from the [`BUR4KBEY/homebrew`](https://github.com/BUR4KBEY/homebrew) tap:

```sh
brew tap bur4kbey/tap https://github.com/BUR4KBEY/homebrew
brew trust --cask bur4kbey/tap/t3-code-fork
brew install --cask bur4kbey/tap/t3-code-fork
```

The cask removes the quarantine flag for you, which skips Gatekeeper's check for this app. After a new release, run `brew update && brew upgrade --cask t3-code-fork`.

Without Homebrew, download the DMG from [Releases](https://github.com/BUR4KBEY/t3code/releases), drag the app to Applications, then run:

```sh
xattr -dr com.apple.quarantine "/Applications/T3 Code (Beta).app"
```

## Running the server on NixOS

On x86_64 Linux, run `nix run .#t3-server -- --help` from this checkout to see the server options. `nix run .#default` runs the same `t3` CLI. Both use the fork's pinned AppImage release without opening the desktop app or requiring a display.

## Installing on Arch Linux

`packaging/fork/PKGBUILD` builds a package named `t3code-nightly-patched`. It replaces `t3code-nightly-bin`.

The package takes the official nightly AppImage named by `pkgver` and rebuilds only its JavaScript (server, web client, Electron main) from the committed `main` branch of your checkout. The native helpers and Electron come from the AppImage, so you need no Rust or C toolchain. Node and pnpm come from the checkout's devenv shell (see below).

Build dependencies: `git` and [devenv](https://devenv.sh/getting-started/). devenv is not a pacman package, so the PKGBUILD checks for it itself.

```sh
git clone git@github.com:BUR4KBEY/t3code.git
cd t3code/packaging/fork
makepkg -Cf
sudo pacman -U t3code-nightly-patched-*-x86_64.pkg.tar.zst
```

The build stops if the rebuilt bundle's file list differs from the official one. That catches build settings drifting away from upstream's release CI. A change that adds a new bundle chunk can also trip it; read the diff before relaxing the check.

## Updating to a newer nightly

```sh
cd packaging/fork
./sync-upstream.sh
makepkg -Cf
sudo pacman -U t3code-nightly-patched-<new version>-x86_64.pkg.tar.zst
git push --force-with-lease origin main
```

`sync-upstream.sh` fetches upstream tags, rebases `main` onto the newest nightly, updates `pkgver` and the checksum, and commits that change. If the rebase hits a conflict, resolve it, run `git rebase --continue`, then run the script again.

It expects a remote named `upstream` pointing at `https://github.com/pingdotgg/t3code`.

## Working on the fork

Each fork change is an ordinary commit on `main`. Keep them few and self-contained so rebases stay cheap, and keep fork-only files under `packaging/fork/` so they never collide with upstream paths. The exceptions are `devenv.nix`, `devenv.yaml`, `devenv.lock`, and a few lines at the end of `.gitignore`, which devenv needs at the repository root.

`devenv shell` gives you the Node version `package.json` pins, from nixpkgs `master` (the `nixpkgs-node` input; the `cachix/devenv-nixpkgs` rolling channel, which supplies everything else, lags behind), and pnpm, which switches itself to the `packageManager` version. pnpm's home, store, and cache live under `.devenv/state`, so nothing is written to your home directory. If upstream bumps `engines.node`, `devenv test` fails; run `devenv update nixpkgs-node` and try again.

To run a change before packaging it, use upstream's dev server with a separate data directory so it doesn't touch your real `~/.t3`:

```sh
devenv shell -- sh -c 'pnpm install && pnpm dev --home-dir ~/.t3-dev'
```

The package build reads committed `main`, not your working tree, so commit before running `makepkg`.

## License

MIT, as upstream. See [LICENSE](./LICENSE). The devenv logo comes from [cachix/devenv](https://github.com/cachix/devenv) (Apache-2.0).
