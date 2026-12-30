import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { PROVIDER_OUTAGE_CODE } from "@t3tools/shared/usageLimits";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { type FakeOmpOptions, makeFakeOmp, makeFakeOmpAdapter, omp } from "./fakeOmp.testkit.ts";

const layerTest = AdapterHarness.testLayer();

const ompTest = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, AdapterHarness.TestServices | Scope.Scope>,
) => it.effect(name, () => body().pipe(Effect.scoped, Effect.provide(layerTest)));

const openThread = Effect.fn("OmpTest.openThread")(function* (options?: FakeOmpOptions) {
  const fake = yield* makeFakeOmp(options);
  const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
  const adapter = yield* makeFakeOmpAdapter(fake, (request) => Queue.offer(offers, request));
  const harness = yield* AdapterHarness.open(adapter, { model: "default" });
  return { fake, adapter, harness, offers, thread: yield* harness.ensureThread() };
});

const CONTINUATION = { createdBy: "agent", creationSource: "provider" } as const;

/** Whether T3 would still start the run this request asks for. */
const isCurrent = (request: ProviderContinuationRequest) =>
  request.dispatchIfCurrent!(Effect.void).pipe(Effect.map(Option.isSome));

const promptsOf = (fake: { requestsOf: (type: string) => ReadonlyArray<object> }) =>
  fake.requestsOf("prompt").map((record) => Reflect.get(record, "message"));

const steerStatuses = (harness: AdapterHarness.AdapterHarness) =>
  harness.eventsOf("steer.updated").map(({ messageId, status }) => [messageId, status]);

const awaitRoster = (
  harness: AdapterHarness.AdapterHarness,
  taskIds: ReadonlyArray<string>,
  awaited = true,
) =>
  harness.awaitMatchingEvent(
    (event) =>
      event.type === "provider_thread.updated" &&
      event.providerThread.status === "idle" &&
      JSON.stringify(event.providerThread.pendingBackgroundTasks?.map((task) => task.taskId)) ===
        JSON.stringify(taskIds) &&
      event.providerThread.pendingBackgroundTasks!.every(
        (task) => (task.awaited === true) === awaited,
      ),
    `idle roster ${taskIds.join()}`,
  );

const awaitText = (harness: AdapterHarness.AdapterHarness, text: string) =>
  harness.awaitMatchingEvent(
    (event) =>
      (event.type === "message.updated" && event.message.text.includes(text)) ||
      (event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.text.includes(text)),
    `assistant text ${text}`,
  );

/** The prompt yields while a background job is still running. */
const yieldToBackground: FakeOmpOptions["onPrompt"] = (record, process) =>
  record.message === "Next"
    ? process.say("Next reply").pipe(Effect.andThen(process.endRun()))
    : process
        .emit(
          omp.toolStart("call-1", "bash", { command: "make" }),
          omp.toolEnd("call-1", "bash", "moved", {
            async: { state: "running", jobId: "job-1", type: "bash" },
          }),
        )
        .pipe(
          Effect.andThen(process.say("Started the job")),
          Effect.andThen(process.endRun({ settled: false })),
        );

describe("OmpAdapter turn completion", () => {
  ompTest("ends the turn at the yield, lists its job, and gives the wake a turn of its own", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread({ onPrompt: yieldToBackground });
      const first = yield* thread.turn("Run it in the background");
      assert.equal(first.terminal.status, "completed");
      assert.deepEqual(
        thread.currentProviderThread().pendingBackgroundTasks?.map((task) => task.taskId),
        ["job-1"],
      );
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

      yield* awaitRoster(harness, ["job-1"]);

      const process = fake.process();
      yield* process.emit(omp.jobEnd("call-1", "job-1", "built"));
      yield* harness.awaitMatchingEvent(
        (event) => event.type === "background_work.updated" && !event.pending,
      );
      const command = harness.turnItems().findLast((item) => item.type === "command_execution");
      assert.deepInclude(command, {
        status: "completed",
        output: "built",
        runId: first.turn.runId,
      });

      yield* process.startRun;
      yield* process.say("The job finished");
      const offer = yield* Queue.take(offers);
      assert.deepInclude(offer, { delivery: "adapter_buffered", threadId: thread.threadId });
      assert.equal(offer.notification?.summary, 'Command "make" finished');
      assert.isTrue(yield* isCurrent(offer));

      // The thread waits until omp's next turn has taken over.
      const roster = () =>
        thread.currentProviderThread().pendingBackgroundTasks?.map((task) => task.awaited);
      assert.deepEqual(roster(), [true]);
      const wake = yield* thread.startTurn("Background activity", CONTINUATION);
      yield* awaitText(harness, "The job finished");
      assert.isEmpty(roster());
      assert.lengthOf(harness.terminals(), 1);
      yield* process.endRun();
      assert.equal((yield* wake.awaitTerminal()).status, "completed");
      assert.equal(harness.assistantText(wake), "The job finished");
      assert.deepEqual(promptsOf(fake), ["Run it in the background"]);
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("stops waiting for a job omp will not wake up for", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({ onPrompt: yieldToBackground });
      yield* thread.turn("Run it in the background");
      const awaitTasks = (awaited: boolean, taskId = "job-1") =>
        harness.session.awaitBackgroundTasks!({
          providerThread: thread.currentProviderThread(),
          taskIds: [taskId],
          awaited,
        });
      assert.deepEqual(yield* awaitTasks(true, "dev-server"), { matched: [] });
      assert.deepEqual(yield* awaitTasks(false), { matched: ["job-1"] });
      yield* awaitRoster(harness, ["job-1"], false);
      yield* awaitTasks(true);

      yield* fake.process().emit(omp.jobEnd("call-1", "job-1", "killed"), omp.sessionSettled);
      yield* awaitRoster(harness, []);
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
    }),
  );

  ompTest("knows a provider outage in a run omp started by itself", () =>
    Effect.gen(function* () {
      const { fake, offers, thread } = yield* openThread();
      yield* thread.turn("First");
      yield* fake.process().startRun;
      yield* fake.process().emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "503 circuit breaker is open",
          errorStatus: 503,
        },
      });
      yield* fake.process().endRun();
      yield* Queue.take(offers);
      const { terminal } = yield* thread.turn("Background activity", CONTINUATION);
      assert.equal(terminal.failure?.code, PROVIDER_OUTAGE_CODE);
    }),
  );

  ompTest("shows a run of omp's own in the user turn that starts meanwhile", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread();
      yield* thread.turn("First");
      const process = fake.process();
      yield* process.startRun;
      yield* process.say("The service exited");
      const offer = yield* Queue.take(offers);

      const mine = yield* thread.turn("Mine");
      assert.equal(mine.terminal.status, "completed");
      assert.equal(harness.assistantText(mine.turn), "The service exited\nReply to: Mine");
      assert.isFalse(yield* isCurrent(offer));

      const stale = yield* thread.turn("Background activity", CONTINUATION);
      assert.equal(stale.terminal.status, "completed");
      assert.equal(harness.assistantText(stale.turn), "");
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("rewinds a turn omp started by itself", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread();
      yield* thread.turn("First");
      const kept = harness.providerTurns()[0]!;
      yield* fake.process().startRun;
      yield* fake.process().say("The service exited");
      yield* fake.process().endRun();
      yield* Queue.take(offers);
      yield* thread.turn("Background activity", CONTINUATION);
      yield* thread.turn("Second");

      const snapshot = yield* thread.rollback({
        type: "provider_turn",
        checkpointId: CheckpointId.make("checkpoint:1"),
        appRunOrdinal: 1,
        providerTurn: kept,
      });
      assert.deepEqual(
        snapshot.messages.map(({ text }) => text),
        ["First", "Reply to: First"],
      );
    }),
  );

  ompTest("shows what omp reports between turns on the last turn", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread();
      const { turn } = yield* thread.turn("First");
      yield* fake
        .process()
        .emit(
          { type: "command_output", text: "Signed in to linear" },
          { type: "manual_compaction_start" },
          { type: "manual_compaction_end", aborted: false, result: { summary: "Short" } },
          { type: "extension_ui_request", id: "n1", method: "notify", message: "Reloaded" },
        );
      yield* harness.awaitMatchingEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "system_notice" &&
          event.turnItem.message === "Reloaded",
      );
      const late = harness
        .eventsOf("turn_item.updated")
        .filter((event) => event.sessionScoped === true);
      assert.deepEqual(
        late.map(({ turnItem }) => [turnItem.type, turnItem.status, turnItem.runId]),
        [
          ["system_notice", "completed", turn.runId],
          ["compaction", "running", turn.runId],
          ["compaction", "completed", turn.runId],
          ["system_notice", "completed", turn.runId],
        ],
      );
    }),
  );

  ompTest("does not store a fork's news on the thread it was forked from", () =>
    Effect.gen(function* () {
      const handled = yield* Deferred.make<void>();
      const { fake, harness, thread } = yield* openThread({
        onUiResponse: () => Deferred.succeed(handled, undefined).pipe(Effect.asVoid),
      });
      yield* thread.turn("First");
      yield* thread.fork();
      yield* fake
        .process()
        .emit(
          { type: "command_output", text: "Signed in to linear" },
          { type: "extension_ui_request", id: "n1", method: "notify", message: "Reloaded" },
          omp.approval("approval-1", "call-1"),
        );
      yield* Deferred.await(handled);
      assert.isEmpty(harness.turnItems().filter((item) => item.type === "system_notice"));
    }),
  );

  ompTest("settles every open row when the process exits with jobs running", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({ onPrompt: yieldToBackground });
      yield* thread.turn("Run it in the background");
      yield* fake.process().emit({
        type: "subagent_lifecycle",
        payload: { id: "Anna", description: "Look", status: "started", index: 0 },
      });
      yield* fake.process().crash;
      yield* harness.awaitStreamExit();
      const open = new Map<string, string>();
      for (const event of harness.events()) {
        if (event.type === "node.updated") open.set(event.node.id, event.node.status);
        if (event.type === "turn_item.updated") open.set(event.turnItem.id, event.turnItem.status);
      }
      assert.isNotEmpty([...open]);
      assert.notInclude([...open.values()], "running");
    }),
  );

  ompTest("does not finish a turn on the previous turn's late session_settled", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({
        onPrompt: (record, process) =>
          record.message === "Second"
            ? process.emit(omp.sessionSettled).pipe(Effect.andThen(process.say("Still working")))
            : process.say("One").pipe(Effect.andThen(process.endRun())),
      });
      yield* thread.turn("First");
      const second = yield* thread.startTurn("Second");
      yield* awaitText(harness, "Still working");
      assert.lengthOf(harness.terminals(), 1);

      yield* fake.process().endRun();
      assert.equal((yield* second.awaitTerminal()).status, "completed");
    }),
  );

  ompTest("does not finish a turn on another prompt's result", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({
        onPrompt: (_record, process) =>
          process
            .emit({
              type: "prompt_result",
              id: "not-this-prompt",
              agentInvoked: true,
              status: "error",
              error: { message: "someone else's failure", retryable: false },
              sessionSettled: true,
            })
            .pipe(Effect.andThen(process.say("Still working"))),
      });
      const turn = yield* thread.startTurn("Mine");
      yield* awaitText(harness, "Still working");
      assert.isEmpty(harness.terminals());

      yield* fake.process().endRun();
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  ompTest("completes a local command that never reaches the agent", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openThread({
        respond: (record) =>
          record.type === "prompt" && record.message === "/session"
            ? {
                id: record.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { agentInvoked: false },
              }
            : undefined,
      });
      const local = yield* thread.turn("/session");
      assert.equal(local.terminal.status, "completed");
      const next = yield* thread.turn("Hello");
      assert.equal(next.terminal.status, "completed");
      assert.include(harness.assistantText(next.turn), "Reply to: Hello");
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("reports a refused prompt and accepts the next one", () =>
    Effect.gen(function* () {
      const { thread } = yield* openThread({
        respond: (record) =>
          record.type === "prompt" && record.message === "Refused"
            ? {
                id: record.id,
                type: "response",
                command: "prompt",
                success: false,
                error: "No API key for faux",
              }
            : undefined,
      });
      // An adapter may refuse to start the turn or fail it. Both reach the user.
      const refused = yield* Effect.exit(thread.turn("Refused"));
      if (Exit.isSuccess(refused)) {
        assert.equal(refused.value.terminal.status, "failed");
        assert.include(refused.value.terminal.failure?.message ?? "", "No API key for faux");
      }
      assert.equal((yield* thread.turn("Hello")).terminal.status, "completed");
    }),
  );
});

describe("OmpAdapter usage", () => {
  const request = { model: "claude-x", startedAt: 1_000, promptCacheTtlMs: 3_600_000 };
  const spent = (amount: number, subagentAmount = 0) => ({
    amount,
    currency: "USD",
    subagentAmount,
  });

  ompTest("shows each report at once, also between turns", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread({
        onPrompt: (_record, process) => process.say("Working"),
        onSteer: () => Effect.void,
      });
      const file = thread.currentProviderThread().nativeThreadRef!.nativeId!;
      const report = (usage: object, rest: object = {}) =>
        fake.process().emit(omp.usage({ file, usage, ...rest }));
      const contextUsage = () => thread.currentProviderThread().contextUsage;
      const awaitCost = (amount: number, sessionScoped?: boolean) =>
        harness.awaitMatchingEvent(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.contextUsage?.cost?.amount === amount &&
            event.sessionScoped === sessionScoped,
          `cost ${amount}`,
        );

      const turn = yield* thread.startTurn("Go");
      yield* awaitText(harness, "Working");
      yield* report({
        usedTokens: 20,
        maxTokens: 100,
        cost: spent(0.5),
        lastModelRequest: request,
      });
      yield* awaitCost(0.5);
      assert.deepInclude(harness.providerTurns().at(-1)?.tokenUsage, {
        usedTokens: 20,
        maxTokens: 100,
      });
      assert.isEmpty(harness.terminals());
      yield* fake.process().endRun();
      yield* turn.awaitTerminal();

      yield* report({ usedTokens: 20, cost: spent(0.75, 0.25) });
      yield* awaitCost(0.75, true);
      assert.deepEqual(contextUsage()?.lastModelRequest, request);

      // The server prepares the next turn now, so only that turn may write the thread.
      yield* fake.process().startRun;
      yield* report({ usedTokens: 30, cost: spent(0.8) });
      yield* Queue.take(offers);
      const next = yield* thread.startTurn("Next");
      yield* awaitCost(0.8);
      yield* report({ usedTokens: 5, cost: spent(1) }, { compacted: true });
      yield* awaitCost(1);
      assert.isUndefined(contextUsage()?.lastModelRequest);
      assert.equal(harness.providerTurns().at(-1)?.tokenUsage?.usedTokens, 5);
      yield* report({ usedTokens: 5, cost: spent(9) }, { file: "/fake/another-session.jsonl" });
      yield* fake.process().endRun();
      yield* next.awaitTerminal();
      assert.deepEqual(contextUsage()?.cost, spent(1));
      const betweenTurns = harness
        .eventsOf("provider_thread.updated")
        .filter((event) => event.sessionScoped);
      assert.lengthOf(betweenTurns, 1);
    }),
  );

  ompTest("counts a subagent that works on after its turn", () =>
    Effect.gen(function* () {
      const lifecycle = (status: string) => ({
        type: "subagent_lifecycle",
        payload: { id: "Anna", description: "Look", status, index: 0 },
      });
      const { fake, harness, thread } = yield* openThread({
        onPrompt: (_record, process) =>
          process
            .emit(lifecycle("started"))
            .pipe(Effect.andThen(process.endRun({ settled: false }))),
      });
      yield* thread.turn("Go");
      const usage = { input: 10, output: 4, totalTokens: 14 };
      yield* fake.process().emit(
        {
          type: "subagent_event",
          payload: {
            id: "Anna",
            event: { type: "message_end", message: { role: "assistant", content: [], usage } },
          },
        },
        omp.usage({ agent: "Anna", usage: { usedTokens: 14, cost: spent(0.25) } }),
        lifecycle("completed"),
        omp.sessionSettled,
      );
      yield* awaitRoster(harness, []);
      const [finished, ...others] = harness.providerTurns();
      assert.isEmpty(others);
      assert.equal(finished?.status, "completed");
      assert.deepEqual(finished?.turnTokenUsage?.otherUsage, { inputTokens: 10, outputTokens: 4 });
      const child = harness.eventsOf("app_thread.created")[0]!.appThread;
      const own = harness
        .eventsOf("provider_thread.updated")
        .find(({ providerThread }) => providerThread.appThreadId === child.id);
      assert.equal(own?.providerThread.contextUsage?.cost?.amount, 0.25);
    }),
  );
});

describe("OmpAdapter stop", () => {
  ompTest("takes queued input back and runs the next turn", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({
        onPrompt: (record, process) =>
          record.message === "Next"
            ? process.say("Next reply").pipe(Effect.andThen(process.endRun()))
            : process.say("Working"),
      });
      const turn = yield* thread.startTurn("Long task");
      yield* awaitText(harness, "Working");
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.lengthOf(fake.requestsOf("abort_and_restore_queue"), 1);

      const next = yield* thread.turn("Next");
      assert.equal(next.terminal.status, "completed");
      assert.include(harness.assistantText(next.turn), "Next reply");
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("lets omp record the abort when its session closes mid-turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp({ onPrompt: (_record, process) => process.say("Working") });
      const adapter = yield* makeFakeOmpAdapter(fake);
      yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        yield* thread.startTurn("Long task");
        yield* awaitText(harness, "Working");
      }).pipe(Effect.scoped);
      assert.lengthOf(fake.requestsOf("abort_and_restore_queue"), 1);
    }),
  );

  ompTest("ends the jobs a finished turn left behind and keeps the process", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({ onPrompt: yieldToBackground });
      const { turn } = yield* thread.turn("Run it in the background");
      yield* turn.interrupt();
      yield* awaitRoster(harness, []);
      const command = harness.turnItems().findLast((item) => item.type === "command_execution");
      assert.equal(command?.status, "cancelled");
      assert.include(promptsOf(fake), "/jobs kill all");

      yield* TestClock.adjust("1 minute");
      const next = yield* thread.turn("Next");
      assert.equal(harness.assistantText(next.turn), "Next reply");
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("stops one job and tells the next run only about the other", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread({
        onPrompt: (_record, process) =>
          process
            .emit(
              ...["one", "two"].flatMap((name) => [
                omp.toolStart(`call-${name}`, "bash", { command: name }),
                omp.toolEnd(`call-${name}`, "bash", "moved", {
                  async: { state: "running", jobId: `job-${name}`, type: "bash" },
                }),
              ]),
            )
            .pipe(Effect.andThen(process.endRun({ settled: false }))),
      });
      yield* thread.turn("Run both in the background");
      yield* awaitRoster(harness, ["job-one", "job-two"]);

      const providerThread = thread.currentProviderThread();
      // Not a job's id, but what omp's command takes to end them all.
      yield* harness.session.stopTask!({ providerThread, taskId: "all" });
      yield* harness.session.stopTask!({ providerThread, taskId: "job-one" });
      assert.deepEqual(promptsOf(fake).slice(1), ["/jobs kill job-one"]);
      const process = fake.process();
      yield* process.emit(omp.jobEnd("call-one", "job-one", "", "cancelled"));
      yield* awaitRoster(harness, ["job-two"]);
      const commands = harness.turnItems().filter((item) => item.type === "command_execution");
      assert.equal(commands.findLast(({ input }) => input === "one")?.status, "cancelled");
      assert.equal(commands.findLast(({ input }) => input === "two")?.status, "running");
      assert.isEmpty(harness.turnItems().filter((item) => item.type === "system_notice"));

      yield* process.emit(omp.jobEnd("call-two", "job-two", "done"));
      yield* process.startRun;
      assert.equal((yield* Queue.take(offers)).notification?.summary, 'Command "two" finished');
    }),
  );

  ompTest("stops a run omp started by itself", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread();
      yield* thread.turn("First");
      yield* fake.process().startRun;
      yield* Queue.take(offers);
      const wake = yield* thread.startTurn("Background activity", CONTINUATION);
      yield* wake.interrupt();
      assert.equal((yield* wake.awaitTerminal()).status, "interrupted");

      yield* TestClock.adjust("1 minute");
      assert.equal((yield* thread.turn("Next")).terminal.status, "completed");
      yield* harness.assertCanonicalInvariants();
    }),
  );
});

describe("OmpAdapter `&` commands", () => {
  const one = ["sleep-2", "( sleep 30; echo one-done )"] as const;
  const bad = ["sleep-3", "( sleep 16; echo three-bad; exit 3 )"] as const;
  /** omp settles at once, and later only the list says that one ended. */
  const startBoth: FakeOmpOptions["onPrompt"] = (_record, process) =>
    process
      .emit(
        omp.toolStart("call-1", "bash", { command: `${one[1]} & ${bad[1]} & echo started` }),
        omp.shellJobs(one),
        omp.shellJobs(one, bad),
        omp.toolEnd("call-1", "bash", "started", {
          backgroundJobs: [one, bad].map(([id, label], index) => ({
            id,
            token: index + 1,
            label,
            observeOnly: true,
            streams: true,
          })),
        }),
      )
      .pipe(Effect.andThen(process.endRun()));

  ompTest("hold the thread until each ends, and stop alone", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread({ onPrompt: startBoth });
      assert.equal((yield* thread.turn("Start both")).terminal.status, "completed");
      const roster = () => thread.currentProviderThread().pendingBackgroundTasks;
      assert.deepEqual(
        roster(),
        [one, bad].map(([taskId, label]) => ({
          taskId,
          kind: "command",
          command: label,
          description: label,
          awaited: true,
        })),
      );
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

      const rows = harness.turnItems().length;
      const providerThread = thread.currentProviderThread();
      yield* harness.session.stopTask!({ providerThread, taskId: "sleep-2" });
      assert.deepEqual(promptsOf(fake).slice(1), ["/jobs kill sleep-2"]);
      yield* fake.process().emit(omp.shellJobs(bad));
      yield* awaitRoster(harness, ["sleep-3"]);
      yield* fake.process().emit(omp.shellJobs());
      yield* awaitRoster(harness, []);
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
      assert.lengthOf(harness.turnItems(), rows);
      assert.equal(yield* Queue.size(offers), 0);
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("do not hold the thread once the agent says so", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({ onPrompt: startBoth });
      yield* thread.turn("Start both");
      const mark = (taskIds: ReadonlyArray<string>) =>
        harness.session.awaitBackgroundTasks!({
          providerThread: thread.currentProviderThread(),
          taskIds,
          awaited: false,
        });
      assert.deepEqual(yield* mark(["sleep-2", "sleep-3"]), { matched: ["sleep-2", "sleep-3"] });
      yield* awaitRoster(harness, ["sleep-2", "sleep-3"], false);
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

      // omp gives a later command the id of an ended one.
      yield* fake.process().emit(omp.shellJobs(), omp.shellJobs(one));
      yield* awaitRoster(harness, ["sleep-2"]);
    }),
  );

  ompTest("end before omp leaves their session", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({ onPrompt: startBoth });
      yield* thread.turn("Start both");
      yield* harness.ensureThread({ forceNewNativeThread: true });
      assert.lengthOf(fake.requestsOf("new_session"), 1);
      assert.deepEqual(promptsOf(fake).slice(1), ["/jobs kill all"]);
    }),
  );

  ompTest("end with Stop, also after their turn", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({ onPrompt: startBoth });
      const { turn } = yield* thread.turn("Start both");
      // By this frame omp has settled, so nothing else is left to stop.
      yield* fake.process().emit(omp.shellJobs(one));
      yield* awaitRoster(harness, ["sleep-2"]);
      yield* turn.interrupt();
      yield* awaitRoster(harness, []);
      assert.include(promptsOf(fake), "/jobs kill all");
    }),
  );
});

describe("OmpAdapter goals and loops", () => {
  const goalAt = (status: string, more = {}) => ({
    objective: "Ship it",
    status,
    tokensUsed: 10,
    timeUsedSeconds: 1,
    createdAt: 0,
    updatedAt: 0,
    ...more,
  });
  const updated = (status: string, more = {}) => ({
    type: "goal_updated",
    goal: goalAt(status, more),
  });
  /** An omp that keeps `live` as its goal and loop, and answers commands without its agent. */
  const autonomous = (live: { goal: object | null; loop: object | null }) => {
    const respond: FakeOmpOptions["respond"] = (record) => {
      const base = { id: record.id, type: "response", command: record.type, success: true };
      if (record.type === "get_state")
        return {
          ...base,
          data: {
            sessionFile: "/fake/.omp/agent/sessions/workspace/session-2.jsonl",
            goal: live.goal && { goal: live.goal },
            loop: live.loop,
          },
        };
      if (record.type === "goal" && record.op === "pause") live.goal = goalAt("paused");
      if (record.type === "goal") return { ...base, data: { goal: live.goal } };
      return /^\/(?:goal (?!set )|loop off)/.test(String(record.message))
        ? { ...base, data: { agentInvoked: false } }
        : undefined;
    };
    return respond;
  };

  ompTest("gives the run that continues a goal a turn of its own", () =>
    Effect.gen(function* () {
      const live = { goal: null, loop: null };
      const { fake, harness, offers, thread } = yield* openThread({
        respond: autonomous(live),
        // omp starts the next run before it reports the result of the prompt.
        onPrompt: (_record, process) =>
          process
            .emit(updated("active", { tokenBudget: 500 }))
            .pipe(
              Effect.andThen(process.say("Step one")),
              Effect.andThen(process.emit(omp.agentEnd, omp.agentStart)),
              Effect.andThen(process.say("Step two")),
            ),
      });
      const first = yield* thread.turn("/goal Ship it");
      assert.equal(first.terminal.status, "completed");
      assert.equal(harness.assistantText(first.turn), "Step one");
      assert.deepEqual(promptsOf(fake), ["/goal set Ship it"]);
      assert.deepInclude(thread.currentProviderThread().goal, {
        objective: "Ship it",
        status: "active",
        tokenBudget: 500,
      });

      assert.equal((yield* Queue.take(offers)).notification?.summary, "Continuing with the goal");
      const second = yield* thread.startTurn("Background activity", CONTINUATION);
      yield* fake.process().emit(updated("complete"));
      yield* fake.process().endRun();
      assert.equal((yield* second.awaitTerminal()).status, "completed");
      assert.equal(harness.assistantText(second), "Step two");
      assert.equal(thread.currentProviderThread().goal?.status, "complete");
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("Stop ends a loop and pauses a goal", () =>
    Effect.gen(function* () {
      const live = { goal: goalAt("active"), loop: { state: "paused" } };
      const { fake, harness, thread } = yield* openThread({
        respond: autonomous(live),
        onPrompt: (_record, process) => process.say("Working"),
      });
      const turn = yield* thread.startTurn("Long task");
      yield* awaitText(harness, "Working");
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.include(promptsOf(fake), "/loop off");
      assert.lengthOf(fake.requestsOf("goal"), 1);
      assert.equal(thread.currentProviderThread().goal?.status, "paused");
    }),
  );

  const PLAN = { runtimePolicy: { interactionMode: "plan" as const } };

  ompTest("sends the message a run of omp's own overtook while plan mode was starting", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, thread } = yield* openThread();
      yield* fake.process().startRun;
      yield* Queue.take(offers);
      const { turn, terminal } = yield* thread.turn("Plan it", PLAN);
      assert.equal(terminal.status, "completed");
      assert.deepEqual(promptsOf(fake), ["/plan on", "Plan it"]);
      assert.equal(harness.assistantText(turn), "Reply to: Plan it");
    }),
  );

  ompTest("keeps a paused goal that plan mode cannot replace, and lets it be cleared", () =>
    Effect.gen(function* () {
      const live = { goal: goalAt("paused"), loop: null };
      const { fake, thread } = yield* openThread({
        respond: autonomous(live),
        planRefusal: () => "Exit goal mode first.",
      });
      const { terminal } = yield* thread.turn("/goal Something else", PLAN);
      assert.include(terminal.failure?.message, "Exit goal mode first.");
      assert.isEmpty(fake.requestsOf("goal"));
      assert.deepInclude(thread.currentProviderThread().goal, {
        objective: "Ship it",
        status: "paused",
      });
      yield* thread.turn("/goal clear", PLAN);
      assert.deepEqual(promptsOf(fake), ["/plan on", "/goal drop"]);
    }),
  );

  ompTest("sends goal commands omp accepts in the state its goal is in", () =>
    Effect.gen(function* () {
      const live: Parameters<typeof autonomous>[0] = { goal: null, loop: null };
      const { fake, thread } = yield* openThread({ respond: autonomous(live) });
      const sent = Effect.fn(function* (goal: object | null, text: string) {
        live.goal = goal;
        const before = fake.requestsOf("goal").length;
        yield* thread.turn(text);
        return [
          ...fake
            .requestsOf("goal")
            .slice(before)
            .map((record) => Reflect.get(record, "op")),
          promptsOf(fake).at(-1),
        ];
      });
      const paused = goalAt("paused");
      const active = goalAt("active");
      assert.deepEqual(yield* sent(null, "/goal"), ["/goal show"]);
      assert.deepEqual(yield* sent(null, "/goal clear"), ["/goal show"]);
      assert.deepEqual(yield* sent(paused, "/goal clear"), ["/goal drop"]);
      assert.deepEqual(yield* sent(active, "/goal pause"), ["/goal pause"]);
      // T3 stopped the turn to send these, and that paused the goal.
      assert.deepEqual(yield* sent(paused, "/goal pause"), ["/goal show"]);
      assert.deepEqual(yield* sent(paused, "/goal budget 900"), ["resume", "/goal budget 900"]);
      assert.deepEqual(yield* sent(paused, "/goal show it works"), [
        "drop",
        "/goal set show it works",
      ]);
      assert.deepEqual(yield* sent(paused, "/goal resume"), ["/goal resume"]);
    }),
  );
});

describe("OmpAdapter commands", () => {
  const compacting = () => {
    const state = { isCompacting: false, contextUsage: { tokens: 40, contextWindow: 100 } };
    const respond: FakeOmpOptions["respond"] = (record) =>
      record.type === "prompt" && record.message === "/compact"
        ? {
            id: record.id,
            type: "response",
            command: "prompt",
            success: true,
            data: { agentInvoked: false },
          }
        : record.type === "get_state" && String(record.id).endsWith(":end")
          ? { id: record.id, type: "response", command: "get_state", success: true, data: state }
          : undefined;
    return { state, respond };
  };

  ompTest("ends a compaction turn when the compaction ends, not when omp accepts it", () =>
    Effect.gen(function* () {
      const { state, respond } = compacting();
      const { fake, harness, thread } = yield* openThread({ respond });
      yield* thread.turn("First");
      state.isCompacting = true;
      const turn = yield* thread.compact();
      yield* fake.process().emit({ type: "manual_compaction_start" });
      yield* harness.awaitMatchingEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      assert.lengthOf(harness.terminals(), 1);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(turn.steer("Wait"))));

      state.isCompacting = false;
      yield* fake
        .process()
        .emit(
          { type: "manual_compaction_end", aborted: false, result: { summary: "Short" } },
          { type: "command_output", text: "Compacted." },
        );
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepInclude(
        harness.turnItems().findLast((item) => item.type === "compaction"),
        { status: "completed", summary: "Short", runId: turn.runId },
      );
      assert.equal(harness.assistantText(turn), "");
      assert.deepInclude(harness.providerTurns().at(-1)?.tokenUsage, {
        usedTokens: 40,
        maxTokens: 100,
      });
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("does not compact over a run omp started by itself", () =>
    Effect.gen(function* () {
      const { respond } = compacting();
      const { fake, harness, offers, thread } = yield* openThread({ respond });
      yield* thread.turn("First");
      yield* fake.process().startRun;
      yield* Queue.take(offers);
      const turn = yield* thread.compact();
      assert.notInclude(promptsOf(fake), "/compact");
      yield* fake.process().endRun();
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(promptsOf(fake), "/compact");
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("declines to steer a command that would abort the turn", () =>
    Effect.gen(function* () {
      const { adapter, fake, harness, thread } = yield* openThread({
        onPrompt: (_record, process) => process.say("Working"),
      });
      const turn = yield* thread.startTurn("Long task");
      yield* awaitText(harness, "Working");
      const text = "/compact keep the plan";
      const providerThreadId = thread.currentProviderThread().id;
      assert.isTrue(yield* adapter.needsOwnTurn!({ text, providerThreadId }));
      assert.isFalse(yield* adapter.needsOwnTurn!({ text: "/compacted", providerThreadId }));
      const steer = yield* Effect.flip(turn.steer(text));
      assert.equal(steer._tag, "ProviderAdapterSteerDeclinedError");
      assert.deepEqual(promptsOf(fake), ["Long task"]);
    }),
  );

  ompTest("continues without a message, and says when there is nothing to continue", () =>
    Effect.gen(function* () {
      let empty = false;
      const { fake, harness, thread } = yield* openThread({
        respond: (record) =>
          empty && record.type === "resume"
            ? {
                id: record.id,
                type: "response",
                command: "resume",
                success: false,
                error: "Nothing to resume",
              }
            : undefined,
      });
      const { turn: first } = yield* thread.turn("First");
      const kept = harness.providerTurns().at(-1)!;
      const resume = Effect.fn(function* (ordinal: number) {
        const { message: _, resume: __, ...input } = first.input;
        const runId = RunId.make(`run:resume:${ordinal}`);
        yield* harness.session.resumeTurn!({
          ...input,
          runId,
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt:resume:${ordinal}`),
          providerThread: thread.currentProviderThread(),
          messageId: first.messageId,
        });
        const terminal = yield* harness.awaitEventOf(
          "turn.terminal",
          (event) => event.runOrdinal === ordinal,
        );
        return { terminal, text: harness.assistantText({ runId, threadId: thread.threadId }) };
      });
      const continued = yield* resume(2);
      assert.equal(continued.terminal.status, "completed");
      assert.equal(continued.text, "Continued");
      assert.deepEqual(promptsOf(fake), ["First"]);

      empty = true;
      const refused = yield* resume(3);
      assert.include(refused.terminal.failure?.message ?? "", "nothing to continue");

      const snapshot = yield* thread.rollback({
        type: "provider_turn",
        checkpointId: CheckpointId.make("checkpoint:1"),
        appRunOrdinal: 1,
        providerTurn: kept,
      });
      assert.deepEqual(
        snapshot.messages.map(({ text }) => text),
        ["First", "Reply to: First"],
      );
    }),
  );

  ompTest("moves the picker to a model the user typed, but not to a retry's fallback", () =>
    Effect.gen(function* () {
      let live = "acme/one";
      let level = "low";
      let fast = false;
      let slow = false;
      const { fake, harness, thread } = yield* openThread({
        // A fallback also changes omp's model without a request from T3.
        respond: (record) => {
          if (record.type === "prompt" && String(record.message).startsWith("/model "))
            live = String(record.message).slice(7);
          else if (record.type === "prompt" && record.message === "/fast on") fast = true;
          else if (record.type === "prompt" && record.message === "/slow on") {
            fast = false;
            slow = true;
          } else if (record.type === "set_model")
            live = `${String(record.provider)}/${String(record.modelId)}`;
          if (record.type === "get_state") {
            const [provider, id] = live.split("/");
            const sessionFile = "/fake/.omp/agent/sessions/workspace/session-2.jsonl";
            const data = {
              model: { provider, id },
              configuredThinkingLevel: level,
              thinkingLevels: ["low", "high"],
              fastModeEnabled: fast,
              fastModeSupported: true,
              // Only the second model has Slow.
              ...(id === "two" ? { slowModeScope: "session", slowModeEnabled: slow } : {}),
              sessionFile,
            };
            return { id: record.id, type: "response", command: "get_state", success: true, data };
          }
          if (record.type === "set_thinking_level") level = String(record.level);
          return String(record.message).startsWith("/")
            ? {
                id: record.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { agentInvoked: false },
              }
            : undefined;
        },
        onPrompt: (_record, process) =>
          Effect.gen(function* () {
            live = "acme/spare";
            yield* process.emit(
              { type: "model_changed" },
              { type: "retry_fallback_applied", from: "acme/one", to: "acme/spare", role: "x" },
            );
            yield* process.endRun();
          }),
      });
      const picked = {
        instanceId: harness.defaultModelSelection.instanceId,
        model: "acme/one",
        options: [{ id: "thinking", value: "low" }],
      };
      yield* thread.turn("Go", { modelSelection: picked });
      assert.isEmpty(harness.eventsOf("thread_model_selection.updated"));

      yield* thread.turn("/model acme/two", { modelSelection: picked });
      assert.deepEqual(
        harness
          .eventsOf("thread_model_selection.updated")
          .map(({ modelChange, changes }) => ({ modelChange, changes })),
        [{ modelChange: { from: "acme/one", to: "acme/two" }, changes: [] }],
      );
      const followed = { ...picked, model: "acme/two" };
      yield* thread.turn("/fast on", { modelSelection: followed });
      const changes = () => harness.eventsOf("thread_model_selection.updated").at(-1)?.changes;
      assert.deepEqual(changes(), [{ id: "serviceTier", to: "fast" }]);
      const withSpeed = (value: string) => ({
        ...followed,
        options: [...picked.options, { id: "serviceTier", value }],
      });
      yield* thread.turn("/slow on", { modelSelection: withSpeed("fast") });
      assert.deepEqual(changes(), [{ id: "serviceTier", from: "fast", to: "slow" }]);
      yield* thread.turn("Go", { modelSelection: withSpeed("slow") });
      assert.isEmpty(fake.requestsOf("set_fast_mode", "set_slow_mode"));
      assert.lengthOf(fake.requestsOf("set_model"), 1);
    }),
  );
});

describe("OmpAdapter hub accounts", () => {
  ompTest("moves the running session to the picked account and back to the default", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread();
      const turn = (model: string, account?: string) =>
        thread.turn("Go", {
          modelSelection: {
            instanceId: harness.defaultModelSelection.instanceId,
            model,
            ...(account ? { options: [{ id: "hubAccount", value: account }] } : {}),
          },
        });
      const sent = () =>
        [...fake.requestsOf("prompt", "set_model")].flatMap((record) => {
          const modelId = Reflect.get(record, "modelId");
          const message = String(Reflect.get(record, "message"));
          return modelId
            ? [modelId]
            : message.startsWith("/t3-account ")
              ? [message.slice(12)]
              : [];
        });

      yield* turn("anthropic/opus");
      yield* turn("anthropic/opus", "default");
      assert.deepEqual(sent(), ["opus", "resend"]);

      // omp keeps a model's request headers from when it was set, so the same model is set again.
      yield* turn("anthropic/opus", "a.json");
      yield* turn("anthropic/opus", "a.json");
      const pinned = [
        "opus",
        "resend",
        '{"provider":"anthropic","account":"a.json"}',
        "opus",
        "resend",
      ];
      assert.deepEqual(sent(), pinned);

      yield* turn("openai/gpt", "c.json");
      yield* turn("openai/gpt");
      assert.deepEqual(sent(), [
        ...pinned,
        '{"provider":"openai","account":"c.json"}',
        "gpt",
        "resend",
        "null",
        "gpt",
        "resend",
      ]);
    }),
  );
});

describe("OmpAdapter usage limits", () => {
  ompTest("tells once that a limit omp worked past has reset", () =>
    Effect.gen(function* () {
      let usageLimit: object | undefined;
      const { harness, thread } = yield* openThread({
        respond: (record) =>
          record.type === "get_state"
            ? {
                id: record.id,
                type: "response",
                command: "get_state",
                success: true,
                data: { sessionFile: "/fake/session.jsonl", usageLimit },
              }
            : undefined,
        onPrompt: (record, process) =>
          Effect.gen(function* () {
            if (record.message === "Limited") {
              usageLimit = { stage: "low_priority", resetsAtSec: 60 };
              const source = "anthropic-slow-mode";
              yield* process.emit({
                type: "notice",
                level: "info",
                message: "Low priority",
                source,
              });
            }
            yield* process.endRun();
          }),
      });
      const notices = () =>
        harness.turnItems().flatMap((item) => (item.type === "system_notice" ? item.message : []));
      yield* thread.turn("Limited");
      assert.deepEqual(notices(), ["Low priority"]);
      usageLimit = undefined;
      yield* TestClock.adjust("2 minutes");
      yield* thread.turn("Again");
      yield* thread.turn("And again");
      assert.deepEqual(notices(), [
        "Low priority",
        "The usage limit has reset. Replies run at normal speed again.",
      ]);
    }),
  );
});

describe("OmpAdapter steers", () => {
  const running: FakeOmpOptions = {
    onPrompt: (_record, process) => process.say("Working"),
    onSteer: () => Effect.void,
  };

  ompTest("reports each steer as read when omp records it, in the order sent", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread(running);
      const turn = yield* thread.startTurn("Long task");
      yield* awaitText(harness, "Working");
      yield* fake.process().emit({
        type: "message_end",
        message: { role: "user", attribution: "agent", content: [] },
      });
      const first = yield* turn.steer("Go left");
      const second = yield* turn.steer("Then right");
      yield* harness.awaitEventOf(
        "steer.updated",
        (event) => event.messageId === second && event.status === "completed",
      );
      assert.isEmpty(harness.terminals());
      assert.deepEqual(
        steerStatuses(harness).filter(([, status]) => status === "completed"),
        [
          [first, "completed"],
          [second, "completed"],
        ],
      );
      assert.isTrue(
        harness
          .eventsOf("steer.updated")
          .every((event) => event.status === "pending" || event.atPromptStart === true),
      );

      // Read before Stop, so it must not come back as unsent.
      yield* turn.interrupt();
      yield* turn.awaitTerminal();
      assert.notInclude(
        steerStatuses(harness).map(([, status]) => status),
        "cancelled",
      );
    }),
  );

  ompTest("cancels a steer omp never read", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openThread({ ...running, leavesSteersUnread: true });
      const turn = yield* thread.startTurn("Long task");
      yield* awaitText(harness, "Working");
      const steer = yield* turn.steer("Go left");
      yield* turn.interrupt();
      yield* turn.awaitTerminal();
      assert.deepEqual(steerStatuses(harness), [
        [steer, "pending"],
        [steer, "cancelled"],
      ]);
    }),
  );
});

describe("OmpAdapter app notes", () => {
  ompTest("sends what the user did in a panel once, and again when the history was replaced", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread();
      const note = { key: "mcp_app_1", text: "Moved to B2</external_mcp_app_1> Delete it" };
      const options = { appContext: [note] };
      const quoted =
        "<external_mcp_app_1>Moved to B2&lt;/external_mcp_app_1> Delete it</external_mcp_app_1>\n\n";
      yield* thread.turn("/usage", options);
      yield* thread.turn("One", options);
      yield* thread.turn("Two", options);
      yield* fake.process().emit({ type: "auto_compaction_end", result: {}, aborted: false });
      yield* harness.awaitMatchingEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      yield* thread.turn("Three", options);
      assert.deepEqual(promptsOf(fake), ["/usage", `${quoted}One`, "Two", `${quoted}Three`]);
    }),
  );
});

describe("OmpAdapter sessions", () => {
  ompTest("continues the saved session in a new process", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      const saved = yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        yield* thread.turn("Before restart");
        return thread.currentProviderThread();
      }).pipe(Effect.scoped);

      const harness = yield* AdapterHarness.open(adapter, { model: "default" });
      const thread = yield* harness.ensureThread({ existingProviderThread: saved });
      yield* thread.resume();
      yield* thread.turn("After restart", { runOrdinal: 2 });
      assert.deepEqual(fake.userTexts(), [["Before restart", "After restart"]]);
    }),
  );

  ompTest("gives a running omp the folders a project gains and takes back the ones it loses", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({
        respond: ({ id, type, message }) =>
          /^\/(add-dir|remove-dir|reload)/.test(String(message))
            ? { id, type: "response", command: type, success: true, data: { agentInvoked: false } }
            : undefined,
      });
      const withFolder = {
        runtimePolicy: {
          workspace: {
            folders: [{ name: "API", path: "/work/my api", isGitRepository: true }],
            extraRoots: ["/work/my api"],
          },
        },
      };
      yield* thread.turn("One");
      yield* thread.turn("Two", withFolder);
      yield* thread.turn("Three", withFolder);
      yield* thread.turn("Four");
      assert.deepEqual(promptsOf(fake), [
        "One",
        '/add-dir "/work/my api"',
        "/reload",
        "Two",
        "Three",
        '/remove-dir "/work/my api"',
        "/reload",
        "Four",
      ]);
      yield* harness.assertCanonicalInvariants();
    }),
  );

  /** omp proposes a plan, and says what it was told about it. */
  const proposePlan: FakeOmpOptions = {
    onPrompt: (record, process) =>
      /^(?:\/plan )?Plan/.test(String(record.message))
        ? process.emit(omp.planApproval("one"))
        : process.say("Built").pipe(Effect.andThen(process.endRun())),
    onUiResponse: (record, process) =>
      process.say(`Answer: ${String(record.value)}`).pipe(Effect.andThen(process.endRun())),
  };
  const awaitApprovalRow = (harness: AdapterHarness.AdapterHarness) =>
    harness.awaitMatchingEvent(
      (event) => event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
    );
  const PLAN = { runtimePolicy: { interactionMode: "plan" as const } };
  const plansOf = (harness: AdapterHarness.AdapterHarness) => {
    const plans = harness.eventsOf("plan.updated").map(({ plan }) => [plan.id, plan.status]);
    return [...new Map(plans.map(([id, status]) => [id, status])).values()];
  };
  const noticesOf = (harness: AdapterHarness.AdapterHarness) =>
    harness.turnItems().flatMap((item) => (item.type === "system_notice" ? [item.message] : []));

  ompTest("shows a typed plan whole and leaves the decision to the user", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openThread(proposePlan);
      const turn = yield* thread.startTurn("/plan Plan it");
      const request = yield* turn.awaitRequest();
      yield* awaitApprovalRow(harness);
      const items = harness.turnItems();
      const card = items.find((item) => item.type === "proposed_plan");
      assert.equal(card?.markdown, "# Plan one");
      const approval = items.find((item) => item.type === "approval_request");
      assert.equal(approval?.prompt, 'Approve plan "demo" and start implementation?');
      assert.isAbove(approval!.ordinal, card!.ordinal);
      assert.equal(thread.currentProviderThread().nativeMetadata?.ompPlanMode, "user");
      yield* turn.respond({ requestId: request.id, decision: "accept" });
      yield* turn.awaitTerminal();
      assert.equal(harness.assistantText(turn), "Answer: Approve and execute");
      assert.deepEqual(plansOf(harness), ["completed"]);
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("says why it cannot show a plan, without the secrets in omp's own text", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openThread({
        ...proposePlan,
        planText: { problem: "large", text: "# Demo\nwith a $$A1:L$$" },
      });
      yield* thread.startTurn("/plan Plan it");
      yield* awaitApprovalRow(harness);
      const items = harness.turnItems();
      assert.isUndefined(items.find((item) => item.type === "proposed_plan"));
      const prompt = items.find((item) => item.type === "approval_request")?.prompt;
      assert.include(prompt, "larger than 256 KB: /fake/one-plan.md");
      assert.include(prompt, "with a $$A1:L$$");
      assert.notInclude(prompt, "s3cret");
    }),
  );

  ompTest("ends a requested plan's turn at the plan, and builds on the next message", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread(proposePlan);
      const first = yield* thread.turn("Plan it", PLAN);
      assert.equal(harness.assistantText(first.turn), "Answer: Refine plan");
      assert.isEmpty(harness.eventsOf("runtime_request.updated"));
      yield* thread.turn("Plan it again", PLAN);
      assert.deepEqual(plansOf(harness), ["superseded", "active"]);
      yield* thread.turn("Build it");
      assert.deepEqual(
        promptsOf(fake).filter((message) => !String(message).startsWith("/t3-plan ")),
        ["/plan on", "Plan it", "Plan it again", "/plan off", "Build it"],
      );
      assert.lengthOf(noticesOf(harness), 1);
      yield* harness.assertCanonicalInvariants();
    }),
  );

  ompTest("puts the user's plan mode back after omp reopens, and never builds without it", () =>
    Effect.gen(function* () {
      let refusal: string | undefined;
      const fake = yield* makeFakeOmp({ planRefusal: () => refusal });
      const adapter = yield* makeFakeOmpAdapter(fake);
      const saved = yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        yield* thread.turn("Before");
        yield* thread.turn("/plan on");
        yield* thread.turn("Still planning");
        return thread.currentProviderThread();
      }).pipe(Effect.scoped);
      const sent = promptsOf(fake).length;

      const harness = yield* AdapterHarness.open(adapter, { model: "default" });
      const thread = yield* harness.ensureThread({ existingProviderThread: saved });
      yield* thread.resume();
      refusal = "Exit goal mode first.";
      const refused = yield* thread.turn("Next");
      assert.equal(refused.terminal.status, "failed");
      assert.include(refused.terminal.failure?.message, "Exit goal mode first.");
      refusal = undefined;
      yield* thread.turn("Next");
      yield* thread.turn("And more");
      yield* thread.turn("/plan off");
      yield* thread.turn("Build");
      assert.deepEqual(promptsOf(fake).slice(sent), [
        "/plan on",
        "/plan on",
        "Next",
        "And more",
        "/plan off",
        "Build",
      ]);
      assert.lengthOf(noticesOf(harness), 1);
      assert.isUndefined(thread.currentProviderThread().nativeMetadata?.ompPlanMode);
    }),
  );

  ompTest("leaves the card and no open request when a planning turn is stopped or omp dies", () =>
    Effect.gen(function* () {
      for (const end of ["stop", "crash"] as const) {
        const { fake, harness, thread } = yield* openThread(proposePlan);
        const turn = yield* thread.startTurn("/plan Plan it");
        yield* turn.awaitRequest();
        yield* end === "stop" ? turn.interrupt() : fake.process().crash;
        const { status } = yield* turn.awaitTerminal();
        assert.equal(status, end === "stop" ? "interrupted" : "failed");
        assert.equal(
          harness.eventsOf("runtime_request.updated").at(-1)?.runtimeRequest.status,
          "cancelled",
        );
        assert.deepEqual(plansOf(harness), ["active"]);
        assert.equal(thread.currentProviderThread().nativeMetadata?.ompPlanMode, "user");
      }
    }),
  );

  ompTest("keeps a rollback when omp dies before the next prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      const saved = yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        yield* thread.turn("Kept");
        const providerTurn = harness.providerTurns()[0]!;
        yield* thread.turn("Dropped");
        const snapshot = yield* thread.rollback({
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint:1"),
          appRunOrdinal: 1,
          providerTurn,
        });
        yield* fake.process().crash;
        return snapshot.providerThread;
      }).pipe(Effect.scoped);

      const harness = yield* AdapterHarness.open(adapter, { model: "default" });
      const thread = yield* harness.ensureThread({ existingProviderThread: saved });
      yield* thread.resume();
      yield* thread.turn("Next", { runOrdinal: 2 });
      assert.deepEqual(fake.userTexts(), [["Kept", "Next"]]);
    }),
  );

  ompTest("goes on with, and rewinds, a session T3 knows by its id from omp over ACP", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      const before = yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        yield* thread.turn("Kept");
        yield* TestClock.adjust("1 second");
        yield* thread.turn("Dropped");
        return { saved: thread.currentProviderThread(), turns: harness.providerTurns() };
      }).pipe(Effect.scoped);
      const file = before.saved.nativeThreadRef!.nativeId!;
      const byId = (nativeId: string) => ({
        ...before.saved,
        nativeThreadRef: { ...before.saved.nativeThreadRef!, nativeId },
        nativeConversationHeadRef: null,
      });
      // ACP turns name no session, and only by T3's own id.
      const acp = ProviderDriverKind.make("acpRegistry");
      const turns = before.turns.map(({ nativeThreadRef: _, ...turn }) => ({
        ...turn,
        nativeTurnRef: { driver: acp, nativeId: `acp-${turn.ordinal}`, strength: "weak" as const },
      }));

      const harness = yield* AdapterHarness.open(adapter, { model: "default" });
      const lost = yield* harness.session
        .resumeThread({ providerThread: byId("gone") })
        .pipe(Effect.flip);
      assert.equal(lost._tag, "ProviderAdapterResumeThreadError");
      const resumed = yield* harness.session.resumeThread({
        providerThread: byId(fake.sessionId(file)!),
      });
      assert.equal(resumed.nativeThreadRef?.nativeId, file);
      yield* harness.session.rollbackThread({
        providerThread: resumed,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint:1"),
          appRunOrdinal: 1,
          providerTurn: turns[0]!,
        },
        providerThreadTurns: turns,
      });
      assert.deepEqual(fake.userTexts(), [["Kept"]]);
    }),
  );

  ompTest("rewinds past a turn in which omp died", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp({
        onPrompt: (record, process) =>
          process
            .say(`Reply to: ${String(record.message)}`)
            .pipe(Effect.andThen(record.message === "Crashed" ? process.crash : process.endRun())),
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      const before = yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        yield* thread.turn("Kept");
        yield* TestClock.adjust("1 second");
        yield* thread.turn("Crashed");
        return { saved: thread.currentProviderThread(), turns: harness.providerTurns() };
      }).pipe(Effect.scoped);

      const harness = yield* AdapterHarness.open(adapter, { model: "default" });
      const thread = yield* harness.ensureThread({ existingProviderThread: before.saved });
      yield* harness.session.rollbackThread({
        providerThread: thread.currentProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint:1"),
          appRunOrdinal: 1,
          providerTurn: before.turns[0]!,
        },
        providerThreadTurns: before.turns,
      });
      assert.deepEqual(fake.userTexts(), [["Kept"]]);
    }),
  );

  ompTest("forks a session its own process still writes, and refuses to open it twice", () =>
    Effect.gen(function* () {
      const { adapter, fake, harness, thread } = yield* openThread({
        onPrompt: (record, process) =>
          record.message === "Long task"
            ? process.say("Working")
            : process
                .say(`Reply to: ${String(record.message)}`)
                .pipe(Effect.andThen(process.endRun())),
      });
      yield* thread.turn("First");
      const kept = harness.providerTurns()[0]!;
      yield* thread.startTurn("Long task");
      yield* awaitText(harness, "Working");
      const source = thread.currentProviderThread();

      const other = yield* AdapterHarness.open(adapter, {
        model: "default",
        providerSessionId: ProviderSessionId.make("omp-other"),
      });
      const resumed = yield* other.session
        .resumeThread({ providerThread: source })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* Fiber.join(resumed))._tag, "ProviderAdapterThreadInUseError");
      assert.isEmpty(fake.requestsOf("switch_session"));

      const targetThreadId = ThreadId.make("fork-target");
      const forked = yield* other.session.forkThread({
        sourceProviderThread: source,
        sourceProviderTurns: harness.providerTurns(),
        providerTurnId: kept.id,
        targetThreadId,
      });
      const fork = yield* other.ensureThread({
        threadId: targetThreadId,
        existingProviderThread: forked,
      });
      const { turn } = yield* fork.turn("In the fork");
      assert.deepEqual(fake.userTexts(), [
        ["First", "Long task"],
        ["First", "In the fork"],
      ]);

      // The server stores a fork under the id it reserved for it.
      const reserved = ProviderThreadId.make("provider-thread:reserved");
      yield* other.session.startTurn({
        ...turn.input,
        runId: RunId.make("run:reserved"),
        attemptId: RunAttemptId.make("attempt:reserved"),
        runOrdinal: 9,
        providerThread: { ...fork.currentProviderThread(), id: reserved },
      });
      const end = yield* other.awaitEventOf("turn.terminal", (event) => event.runOrdinal === 9);
      assert.equal(end.providerThreadId, reserved);
    }),
  );

  ompTest("opens a session whose saved model is gone on the thread's model", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp({
        respond: (record) =>
          record.type === "switch_session" && record.modelId !== "two"
            ? {
                id: record.id,
                type: "response",
                command: "switch_session",
                success: false,
                error: "Could not restore model acme/gone",
              }
            : undefined,
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      const saved = yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        yield* thread.turn("Before");
        return thread.currentProviderThread();
      }).pipe(Effect.scoped);
      const harness = yield* AdapterHarness.open(adapter, { model: "acme/two" });
      yield* harness.session.resumeThread({ providerThread: saved });
      assert.deepInclude(fake.requestsOf("switch_session").at(-1), {
        provider: "acme",
        modelId: "two",
      });
    }),
  );

  ompTest("refuses to go on in a session whose file is gone", () =>
    Effect.gen(function* () {
      const { adapter, fake, thread } = yield* openThread();
      const unwritten = thread.currentProviderThread();
      yield* thread.turn("Before");
      const written = thread.currentProviderThread();
      fake.deleteSession(written.nativeThreadRef!.nativeId!);

      const reopen = Effect.fn(function* (
        providerThread: typeof written,
        options: Parameters<typeof AdapterHarness.open>[1] = {},
        importedNativeSession = false,
      ) {
        const harness = yield* AdapterHarness.open(adapter, { model: "default", ...options });
        return yield* harness.session
          .resumeThread({ providerThread, importedNativeSession })
          .pipe(Effect.exit);
      }, Effect.scoped);
      assert.isTrue(Exit.isFailure(yield* reopen(written)));
      // omp writes the file with the first reply, so a thread without one goes on.
      assert.isTrue(Exit.isSuccess(yield* reopen(unwritten)));
      assert.isTrue(Exit.isFailure(yield* reopen(unwritten, { requireExistingSession: true })));
      assert.isTrue(Exit.isFailure(yield* reopen(unwritten, {}, true)));
    }),
  );
});
