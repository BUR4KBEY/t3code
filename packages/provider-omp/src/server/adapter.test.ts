import { assert, describe, it } from "@effect/vitest";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";

import { type FakeOmpOptions, makeFakeOmp, makeFakeOmpAdapter, omp } from "./fakeOmp.testkit.ts";

const layerTest = AdapterHarness.testLayer();

const ompTest = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, AdapterHarness.TestServices | Scope.Scope>,
) => it.effect(name, () => body().pipe(Effect.scoped, Effect.provide(layerTest)));

const openThread = Effect.fn("OmpTest.openThread")(function* (options?: FakeOmpOptions) {
  const fake = yield* makeFakeOmp(options);
  const adapter = yield* makeFakeOmpAdapter(fake);
  const harness = yield* AdapterHarness.open(adapter, { model: "default" });
  return { fake, adapter, harness, thread: yield* harness.ensureThread() };
});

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
const yieldToBackground: FakeOmpOptions["onPrompt"] = (_record, process) =>
  process.say("Started the job").pipe(Effect.andThen(process.endRun({ settled: false })));

describe("OmpAdapter turn completion", () => {
  ompTest("keeps the turn open until background work settles the session", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openThread({ onPrompt: yieldToBackground });
      const turn = yield* thread.startTurn("Run it in the background");
      yield* awaitText(harness, "Started the job");

      const process = fake.process();
      yield* process.emit(omp.agentStart);
      yield* process.say("The job finished");
      yield* process.emit(omp.agentEnd);
      yield* awaitText(harness, "The job finished");
      assert.isEmpty(harness.terminals());

      yield* process.emit(omp.sessionSettled);
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(harness.assistantText(turn), "The job finished");
      yield* harness.assertCanonicalInvariants();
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

  // OMP sends no aborted prompt_result here: the prompt already completed when it yielded.
  ompTest("marks the turn interrupted when only background work is left", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openThread({ onPrompt: yieldToBackground });
      const turn = yield* thread.startTurn("Run it in the background");
      yield* awaitText(harness, "Started the job");
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      yield* harness.assertCanonicalInvariants();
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
});
