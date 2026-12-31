import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceAccount } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { offerHubAccounts } from "./account.ts";
import { makeFakeOmp } from "./fakeOmp.testkit.ts";
import { applyOmpModel, ompLaunchArgs, ompToollessArgs } from "./launch.ts";
import { checkOmpProviderStatus, parseOmpCommands, parseOmpModels } from "./status.ts";
import { inertOmpPrompt, makeOmpTextGeneration } from "./textGeneration.ts";

const model = (provider: string, id: string) => ({ provider, id });

describe("omp launch arguments", () => {
  it.effect.each([
    "--yolo",
    "--auto-approve",
    "--approval-mode=yolo",
    // omp lets a flag follow --plan, so this would really turn approvals off.
    "--plan --yolo",
    "--mode text",
    "--no-ui",
    "-y",
    "-- hello",
    "hello",
    // omp would take the permission flag T3 appends as the model.
    "--thinking high --model",
  ])("rejects %s", (launchArgs) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(ompLaunchArgs({ launchArgs }));
      assert.equal(error.operation, "launch");
    }),
  );

  it.effect("keeps extensions for threads and drops them where omp refuses them", () =>
    Effect.gen(function* () {
      const settings = { launchArgs: "--profile work -e ./ext.ts --ext-flag on --config=a.yml" };
      assert.deepEqual(yield* ompLaunchArgs(settings), [
        "--mode",
        "rpc-ui",
        "--allow-home",
        "--profile",
        "work",
        "-e",
        "./ext.ts",
        "--ext-flag",
        "on",
        "--config=a.yml",
      ]);
      assert.deepEqual(yield* ompToollessArgs(settings), [
        "--mode",
        "rpc",
        "--allow-home",
        "--profile",
        "work",
        "--config",
        "a.yml",
        "--no-session",
        "--no-tools",
      ]);
    }),
  );
});

describe("applyOmpModel", () => {
  const baseline = {
    model: model("acme", "base"),
    configuredThinkingLevel: "medium",
    fastModeEnabled: false,
    fastModeSupported: true,
  };
  const apply = Effect.fn(function* (
    state: Record<string, unknown>,
    selected: string,
    options: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> = [],
  ) {
    const live = { ...state };
    const sent: Array<Record<string, unknown>> = [];
    yield* applyOmpModel(
      {
        request: (record) =>
          Effect.sync(() => {
            if (record["type"] === "get_state") return { ...live };
            sent.push(record);
            if (record["type"] === "set_model") {
              live["model"] = model(String(record["provider"]), String(record["modelId"]));
            }
            return undefined;
          }),
      },
      { instanceId: ProviderInstanceId.make("omp"), model: selected, options },
      baseline,
    );
    return sent;
  });

  it.effect("sends nothing when the session already matches", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* apply(baseline, "default"), []);
      assert.deepEqual(yield* apply(baseline, "acme/base"), []);
    }),
  );

  it.effect("keeps slashes in the model id and applies its options", () =>
    Effect.gen(function* () {
      const sent = yield* apply(baseline, "router/acme/big", [
        { id: "thinking", value: "high" },
        { id: "fastMode", value: true },
      ]);
      assert.deepEqual(sent, [
        { type: "set_model", provider: "router", modelId: "acme/big" },
        { type: "set_thinking_level", level: "high" },
        { type: "set_fast_mode", enabled: true },
      ]);
    }),
  );

  it.effect("returns to the baseline and leaves the paid tier", () =>
    Effect.gen(function* () {
      const sent = yield* apply(
        {
          ...baseline,
          model: model("acme", "big"),
          configuredThinkingLevel: "max",
          fastModeEnabled: true,
        },
        "default",
      );
      assert.deepEqual(sent, [
        { type: "set_model", provider: "acme", modelId: "base" },
        { type: "set_thinking_level", level: "medium" },
        { type: "set_fast_mode", enabled: false },
      ]);
    }),
  );

  it.effect("skips a saved Fast option the model cannot use", () =>
    Effect.gen(function* () {
      const sent = yield* apply({ ...baseline, fastModeSupported: false }, "acme/base", [
        { id: "fastMode", value: true },
      ]);
      assert.deepEqual(sent, []);
    }),
  );

  it.effect.each([
    { name: "turns Slow on", state: {}, pick: "slow", sent: ["set_slow_mode", true] },
    {
      name: "replaces Slow",
      state: { slowModeEnabled: true },
      pick: "fast",
      sent: ["set_fast_mode", true],
    },
    {
      name: "leaves Slow",
      state: { slowModeEnabled: true },
      pick: "default",
      sent: ["set_slow_mode", false],
    },
    {
      name: "keeps an earlier Fast pick",
      state: {},
      pick: undefined,
      sent: ["set_fast_mode", true],
    },
    // It would change every session of the user.
    {
      name: "never sets a global Slow",
      state: { slowModeScope: "global" },
      pick: "slow",
      sent: undefined,
    },
    {
      name: "never leaves a global Slow",
      state: { slowModeScope: "global", slowModeEnabled: true },
      pick: "default",
      sent: undefined,
    },
  ])("$name", ({ state, pick, sent }) =>
    Effect.gen(function* () {
      const requests = yield* apply(
        { ...baseline, slowModeScope: "session", slowModeEnabled: false, ...state },
        "acme/base",
        [pick === undefined ? { id: "fastMode", value: true } : { id: "serviceTier", value: pick }],
      );
      assert.deepEqual(requests, sent ? [{ type: sent[0], enabled: sent[1] }] : []);
    }),
  );
});

/** A process that writes `stdout` and ends. */
const endedProcess = (stdout: string, exitCode: number) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(999_999_999),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

describe("omp discovery", () => {
  it.effect.each([
    {
      name: "reports an omp that quits without a model as signed out",
      models: [],
      expected: { status: "error", auth: { status: "unauthenticated" } },
      logins: ["acme"],
    },
    {
      name: "takes no state from the second start of an omp that crashed while signed in",
      models: [model("openai", "gpt-5")],
      expected: { status: "ready", auth: { status: "unknown" }, modelsIncomplete: true },
      logins: [],
    },
  ])("$name", ({ models, expected, logins }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp({
        respond: ({ id, type }) => {
          const data =
            type === "get_login_providers"
              ? { providers: [{ id: "acme", name: "Acme", available: true }] }
              : type === "get_available_models"
                ? { models }
                : undefined;
          return data && { id, type: "response", command: type, success: true, data };
        },
      });
      const reported: Array<string> = [];
      const snapshot = yield* checkOmpProviderStatus(
        { enabled: true, binaryPath: "omp", launchArgs: "", customModels: [] },
        {},
        "/",
        ({ providers }) => Effect.sync(() => void reported.push(...providers.map(({ id }) => id))),
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            const args = ChildProcess.isStandardCommand(command) ? command.args : [];
            if (args.includes("--version")) return Effect.succeed(endedProcess("omp/19.8.14\n", 0));
            return args.includes("--model")
              ? fake.spawner.spawn(command)
              : Effect.succeed(endedProcess("", 1));
          }),
        ),
      );
      assert.containSubset(snapshot, { installed: true, ...expected });
      assert.deepEqual(
        snapshot.models.map(({ slug }) => slug),
        ["default"],
      );
      assert.deepEqual(reported, logins);
    }),
  );
  it.effect("does not report a failed model listing as a complete one", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp({
        respond: ({ id, type }) =>
          type === "get_available_models"
            ? { id, type: "response", command: type, success: false, error: "catalog is locked" }
            : undefined,
      });
      const snapshot = yield* checkOmpProviderStatus(
        { enabled: true, binaryPath: "omp", launchArgs: "", customModels: [] },
        {},
        "/",
        () => Effect.void,
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) && command.args.includes("--version")
              ? Effect.succeed(endedProcess("omp/19.8.14\n", 0))
              : fake.spawner.spawn(command),
          ),
        ),
      );
      assert.containSubset(snapshot, {
        installed: true,
        status: "ready",
        modelsIncomplete: true,
        message:
          "oh-my-pi is installed, but T3 Code could not read its models and commands. catalog is locked",
      });
    }),
  );

  it("offers only the thinking levels and speed a model supports", () => {
    const parsed = parseOmpModels(
      {
        models: [
          {
            ...model("anthropic", "always-thinks"),
            api: "anthropic-messages",
            reasoning: true,
            thinking: { efforts: ["low", "high"], requiresEffort: true },
            compat: { firstPartyProvider: true },
          },
          {
            ...model("relay", "optional-thinking"),
            api: "anthropic-messages",
            reasoning: true,
            thinking: { efforts: ["low"] },
            compat: { firstPartyProvider: false },
          },
          { ...model("relay", "plain"), api: "openai-completions", reasoning: false },
          { ...model("openai", "both-speeds"), api: "openai-responses" },
          {
            ...model("openai-codex", "no-fast"),
            api: "openai-codex-responses",
            serviceTiers: ["ultrafast"],
          },
          { ...model("google-vertex", "fast-only"), api: "google-vertex" },
        ],
      },
      { model: model("anthropic", "always-thinks"), configuredThinkingLevel: "high" },
    );
    const options = parsed?.models.map(({ slug, capabilities }) => [
      slug,
      capabilities?.optionDescriptors?.map((descriptor) =>
        descriptor.type === "select" ? descriptor.options.map(({ id }) => id) : descriptor.id,
      ),
    ]);
    assert.deepEqual(options, [
      ["anthropic/always-thinks", [["auto", "low", "high"], "fastMode"]],
      ["relay/optional-thinking", [["auto", "off", "low"]]],
      ["relay/plain", []],
      ["openai/both-speeds", [["default", "fast", "slow"]]],
      ["openai-codex/no-fast", [["default", "slow"]]],
      ["google-vertex/fast-only", ["fastMode"]],
    ]);
    assert.deepEqual(parsed?.defaultCapabilities, parsed?.models[0]?.capabilities);
  });

  it("offers a hub's accounts for the models they serve, and only behind a proxy", () => {
    const proxied = { baseUrl: "https://proxy.test/p" };
    const parsed = parseOmpModels(
      {
        models: [
          { ...model("anthropic", "opus"), ...proxied },
          { ...model("anthropic", "direct"), baseUrl: "https://api.anthropic.com" },
          { ...model("openai", "gpt"), ...proxied },
          // CLIProxyAPI's names for "gpt" and "kimi" on its Claude route.
          { ...model("anthropic", "claude-fable-5-dd-tpg"), ...proxied },
          { ...model("anthropic", "claude-fable-5-dd-imik"), ...proxied },
          { ...model("acme", "other"), ...proxied },
        ],
      },
      { model: model("anthropic", "opus") },
    );
    const account = (
      id: string,
      driver: string,
      models: ReadonlyArray<string>,
      email?: string,
    ): UsageLimitSourceAccount => ({
      id,
      driver: ProviderDriverKind.make(driver),
      models,
      ...(email ? { email, plan: "Max" } : {}),
      usageLimits: { checkedAt: "2026-01-01T00:00:00.000Z", windows: [] },
    });
    const accountsOf = (accounts: ReadonlyArray<UsageLimitSourceAccount>) =>
      offerHubAccounts(
        {
          instanceId: ProviderInstanceId.make("omp"),
          driver: ProviderDriverKind.make("omp"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "default",
              name: "OMP default",
              isCustom: false,
              capabilities: parsed!.defaultCapabilities,
            },
            ...parsed!.models,
          ],
        },
        [
          {
            id: UsageLimitSourceId.make("hub"),
            kind: "cliproxy",
            label: "hub",
            checkedAt: "2026-01-01T00:00:00.000Z",
            accounts,
          },
        ],
      ).models.flatMap(({ slug, capabilities }) =>
        (capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
          descriptor.id === "hubAccount" && descriptor.type === "select"
            ? [[slug, descriptor.currentValue, descriptor.options.map(({ label }) => label)]]
            : [],
        ),
      );
    const claude = [
      account("a.json", "claudeAgent", ["opus"], "a@x.test"),
      account("b.json", "claudeAgent", ["opus"]),
    ];
    assert.deepEqual(accountsOf([...claude, account("c.json", "codex", ["gpt"])]), [
      ["anthropic/opus", "default", ["Default", "a@x.test (Max)", "b"]],
    ]);
    const codex = [account("c.json", "codex", ["gpt"]), account("d.json", "codex", ["gpt"])];
    assert.deepEqual(accountsOf([...claude, ...codex]), [
      ["anthropic/opus", "default", ["Default", "a@x.test (Max)", "b"]],
      ["openai/gpt", "default", ["Default", "c", "d"]],
      ["anthropic/claude-fable-5-dd-tpg", "default", ["Default", "c", "d"]],
    ]);
    assert.deepEqual(accountsOf([]), []);
  });

  it("separates skills from commands", () => {
    const { skills, slashCommands } = parseOmpCommands({
      commands: [
        { name: "compact", description: " Compact ", input: { hint: "" }, source: "builtin" },
        { name: "skill:review", description: "", source: "skill" },
        { name: "skill:team/review", source: "skill" },
      ],
    });
    assert.deepEqual(slashCommands, [
      { name: "compact", description: "Compact" },
      { name: "skill:team/review" },
    ]);
    assert.deepEqual(
      skills.map(({ name }) => name),
      ["review"],
    );
  });
});

describe("review guides", () => {
  const writeGuide = Effect.fn(function* (tools: ReadonlyArray<string>) {
    const fake = yield* makeFakeOmp({
      respond: ({ id, type }) => {
        const data =
          type === "get_state"
            ? { dumpTools: tools.map((name) => ({ name })) }
            : type === "get_last_assistant_text"
              ? { text: '{"stops":[]}' }
              : undefined;
        return data && { id, type: "response", command: type, success: true, data };
      },
    });
    const launches: Array<ChildProcess.StandardCommand> = [];
    const generation = yield* makeOmpTextGeneration(
      { binaryPath: "omp", launchArgs: "--config=mine.yml -e ./ext.ts --tools bash" },
      {},
    ).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.command === "git")
            return Effect.succeed(endedProcess("", 0));
          launches.push(command);
          return fake.spawner.spawn(command);
        }),
      ),
    );
    const guide = yield* generation
      .generateReviewGuide({
        cwd: "/checkout",
        projectCwd: "/project",
        modelSelection: { instanceId: ProviderInstanceId.make("omp"), model: "default" },
        number: 1,
        title: "Add sub",
        description: "",
        baseBranch: "main",
        baseCommit: "a".repeat(40),
        settledReview: "",
      })
      .pipe(Effect.result);
    return { guide, launch: launches[0]!, prompts: fake.requestsOf("prompt") };
  });

  it.effect("runs omp with reading tools only, outside the checkout under review", () =>
    Effect.gen(function* () {
      const { guide, launch, prompts } = yield* writeGuide(["read", "grep"]);
      assert.deepEqual(Result.getOrThrow(guide), { stops: [] });
      assert.lengthOf(prompts, 1);
      const args = launch.args.join(" ");
      assert.include(args, "--config /project/mine.yml --no-session --no-tools --tools read,grep");
      assert.notMatch(args, /bash|ext\.ts/);
      // omp would load the checkout's own `.env` and `.omp/config.yml` there.
      assert.notInclude(launch.options.cwd, "/checkout");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("asks nothing of an omp that loaded more than its reading tools", () =>
    Effect.gen(function* () {
      const { guide, prompts } = yield* writeGuide(["read", "write"]);
      assert.isTrue(Result.isFailure(guide));
      assert.deepEqual(prompts, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it("keeps omp from running commands or attaching files quoted in a generation prompt", () => {
  const prompt = inertOmpPrompt("/share\nsee @~/.ssh/id_rsa and (@'my file')");
  assert.isFalse(prompt.startsWith("/"));
  assert.notMatch(prompt, /@[~'"./\w]/);
});
