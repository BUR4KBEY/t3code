import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { NodeId, ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterEvent,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makeOmpDialogs } from "./dialogs.ts";

const layer = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

// Dialogs read only these fields of the turn.
const turn = {
  threadId: "thread",
  runId: "run",
  attemptId: "attempt",
  rootNodeId: "root",
  providerThread: { id: "provider-thread" },
  runtimePolicy: { runtimeMode: "approval-required" },
} as unknown as ProviderAdapterTurnInput;

const setup = Effect.fnUntraced(function* (activeTurn: ProviderAdapterTurnInput | null = turn) {
  const sent: Array<Record<string, unknown>> = [];
  const events: Array<ProviderAdapterEvent> = [];
  const dialogs = yield* makeOmpDialogs({
    connection: { send: (record) => Effect.sync(() => void sent.push(record)) },
    providerSessionId: ProviderSessionId.make("session"),
    emit: (event) => Effect.sync(() => void events.push(event)),
    turn: () => activeTurn,
    ordinal: () => 101,
    toolNode: (id) => (id === "call" ? NodeId.make("call-node") : undefined),
    readPlan: () => Effect.succeed(true),
    showPlan: () => Effect.void,
    planApproved: Effect.void,
  });
  const requests = () =>
    events.flatMap((event) =>
      event.type === "runtime_request.updated" ? [event.runtimeRequest] : [],
    );
  return {
    ...dialogs,
    sent,
    requests,
    parents: () =>
      events.flatMap((event) => (event.type === "node.updated" ? [event.node.parentNodeId] : [])),
    items: () =>
      events.flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : [])),
    show: (request: Record<string, unknown>) =>
      dialogs
        .handle({ type: "extension_ui_request", id: "ui", ...request })
        .pipe(Effect.map(() => requests().at(-1)!)),
  };
});

const bashApproval = {
  method: "select",
  approval: true,
  toolCallId: "call",
  title: "Allow tool: bash\nCommand: rm x",
  options: ["Approve", "Approve bash for this session", "Deny"],
};

describe("makeOmpDialogs", () => {
  it.effect("answers a tool approval with omp's own choice", () =>
    Effect.gen(function* () {
      for (const [decision, value] of [
        ["accept", "Approve"],
        ["acceptForSession", "Approve bash for this session"],
        ["decline", "Deny"],
      ] as const) {
        const dialogs = yield* setup();
        const request = yield* dialogs.show(bashApproval);
        assert.strictEqual(request.kind, "command");
        yield* dialogs.respond({ requestId: request.id, decision });
        assert.deepEqual(dialogs.sent, [{ type: "extension_ui_response", id: "ui", value }]);
        assert.strictEqual(dialogs.requests().at(-1)?.status, "resolved");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("ties an approval to the call that asks, or to the one it runs in", () =>
    Effect.gen(function* () {
      const dialogs = yield* setup();
      yield* dialogs.show(bashApproval);
      yield* dialogs.show({
        ...bashApproval,
        id: "ui-2",
        toolCallId: "inner",
        parentToolCallId: "call",
      });
      yield* dialogs.show({ ...bashApproval, id: "ui-3", toolCallId: "unknown" });
      assert.deepEqual(dialogs.parents().map(String), ["call-node", "call-node", "root"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never approves without a turn to show the request in", () =>
    Effect.gen(function* () {
      const dialogs = yield* setup(null);
      yield* dialogs.show(bashApproval);
      assert.deepEqual(dialogs.sent, [
        { type: "extension_ui_response", id: "ui", cancelled: true },
      ]);
      assert.deepEqual(dialogs.requests(), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("sends one ask answer per question, with typed text apart from the options", () =>
    Effect.gen(function* () {
      const dialogs = yield* setup();
      const request = yield* dialogs.show({
        method: "ask",
        questions: [
          { id: "db", question: "Which?", options: [{ label: "Postgres" }] },
          { id: "on", question: "What?", options: [{ label: "Auth" }], multi: true },
          { id: "skip", question: "Else?", options: [{ label: "No" }] },
        ],
      });
      yield* dialogs.respond({
        requestId: request.id,
        answers: { q1: "DuckDB", q2: ["Auth", "Search"] },
      });
      assert.deepEqual(dialogs.sent[0]?.["answers"], [
        { id: "db", selectedOptions: [], customInput: "DuckDB" },
        { id: "on", selectedOptions: ["Auth"], customInput: "Search" },
        { id: "skip", selectedOptions: [] },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("closes the card when omp times out, and refuses a late answer", () =>
    Effect.gen(function* () {
      const dialogs = yield* setup();
      const request = yield* dialogs.show({ method: "confirm", title: "Go?", timeout: 1_000 });
      yield* TestClock.adjust(1_000);
      yield* dialogs.show({ id: "cancel-1", method: "cancel", targetId: "ui" });
      assert.strictEqual(dialogs.requests().at(-1)?.status, "expired");
      yield* dialogs.respond({ requestId: request.id, decision: "accept" }).pipe(Effect.flip);
      assert.deepEqual(dialogs.sent, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("cancels every open dialog once", () =>
    Effect.gen(function* () {
      const dialogs = yield* setup();
      yield* dialogs.show({ id: "a", method: "input", title: "Name" });
      yield* dialogs.show({ id: "b", method: "editor", title: "Notes", prefill: "x" });
      yield* dialogs.cancel;
      yield* dialogs.cancel;
      assert.deepEqual(
        dialogs.sent.map(({ id, cancelled }) => [id, cancelled]),
        [
          ["a", true],
          ["b", true],
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not put a secret prompt in the thread", () =>
    Effect.gen(function* () {
      const dialogs = yield* setup();
      yield* dialogs.show({ method: "input", title: "API key", secret: true });
      assert.deepEqual(dialogs.requests(), []);
      assert.strictEqual(dialogs.sent[0]?.["cancelled"], true);
      assert.strictEqual(dialogs.items()[0]?.type, "system_notice");
    }).pipe(Effect.provide(layer)),
  );
});
