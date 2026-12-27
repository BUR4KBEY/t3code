import { assert } from "@effect/vitest";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { OMP_PROVIDER } from "./capabilities.ts";
import { type FakeOmpOptions, makeFakeOmp, makeFakeOmpAdapter, omp } from "./fakeOmp.testkit.ts";

const makeFixture = Effect.fn("OmpContract.makeFixture")(function* (options?: FakeOmpOptions) {
  const fake = yield* makeFakeOmp(options);
  return { adapter: yield* makeFakeOmpAdapter(fake), fake };
});

/** A prompt that keeps running until the test acts on it. */
const makeRunning = Effect.fn("OmpContract.makeRunning")(function* () {
  const started = yield* Deferred.make<void>();
  const fixture = yield* makeFixture({
    onPrompt: () => Deferred.succeed(started, undefined).pipe(Effect.asVoid),
  });
  return { ...fixture, awaitTurnStarted: Deferred.await(started) };
});

const failWith = (message: string, httpStatus: number) =>
  makeFixture({
    onPrompt: (_record, process) =>
      process.endRun({
        status: "error",
        error: { message, provider: "faux", model: "faux-1", retryable: false, httpStatus },
      }),
  });

AdapterContract.suite("OmpAdapter", {
  driver: OMP_PROVIDER,
  defaultModel: "default",
  idle: () => makeFixture(),
  basicTurn: () => makeFixture(),
  multiTurn: () => makeFixture(),
  interruptTurn: () => makeRunning(),
  runtimeRequest: () =>
    Effect.gen(function* () {
      const { adapter, fake } = yield* makeFixture({
        onPrompt: (_record, process) =>
          process.emit(
            omp.toolStart("call-1", "bash", { command: "echo hello" }),
            omp.approval("approval-1", "call-1"),
          ),
        onUiResponse: (_record, process) =>
          Effect.gen(function* () {
            yield* process.emit(omp.toolEnd("call-1", "bash", "hello"));
            yield* process.say("Approved");
            yield* process.endRun();
          }),
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() =>
            assert.deepEqual(fake.requestsOf("extension_ui_response"), [
              { type: "extension_ui_response", id: "approval-1", value: "Approve" },
            ]),
          ),
      };
    }),
  turnFailure: () =>
    failWith("400 faux provider failure", 400).pipe(
      Effect.map((fixture) => ({
        ...fixture,
        verify: (harness) =>
          Effect.sync(() =>
            assert.include(
              harness.terminals()[0]?.failure?.message ?? "",
              "faux provider failure",
              "the user sees OMP's error text",
            ),
          ),
      })),
    ),
  usageLimitFailure: () => failWith("429 You exceeded your current quota", 429),
  transportCrashMidTurn: () =>
    makeRunning().pipe(
      Effect.map((fixture) => ({
        ...fixture,
        triggerCrash: Effect.suspend(() => fixture.fake.process().crash),
      })),
    ),
  hungOpen: () =>
    Effect.gen(function* () {
      const hangReady = yield* Deferred.make<void>();
      const { adapter } = yield* makeFixture({ hangReady });
      return { adapter, awaitHanging: Deferred.await(hangReady), timeoutAdvance: "2 minutes" };
    }),
  steerTurn: () =>
    makeRunning().pipe(
      Effect.map((fixture) => ({
        ...fixture,
        steerText: "Go left",
        verify: () =>
          Effect.sync(() =>
            assert.deepEqual(fixture.fake.userTexts(), [["Initial prompt", "Go left"]]),
          ),
      })),
    ),
  forkThread: () =>
    makeFixture().pipe(
      Effect.map((fixture) => ({
        ...fixture,
        verify: () =>
          Effect.sync(() =>
            assert.deepEqual(
              fixture.fake.userTexts(),
              [["Before fork"], ["Before fork", "After fork"]],
              "the fork keeps the history and leaves the source session alone",
            ),
          ),
      })),
    ),
  rollbackThread: () =>
    makeFixture().pipe(
      Effect.map((fixture) => ({
        ...fixture,
        verify: () =>
          Effect.sync(() =>
            assert.deepEqual(
              fixture.fake.userTexts().at(-1),
              ["Turn after rollback"],
              "OMP no longer sees the rolled back turn",
            ),
          ),
      })),
    ),
});
