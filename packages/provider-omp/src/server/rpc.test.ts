import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeFakeOmp } from "./fakeOmp.testkit.ts";
import { makeOmpConnection, makeOmpDecoder } from "./rpc.ts";

it.effect("asks for delta message updates and still connects to an omp that refuses", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeOmp({
      respond: ({ id, type }) =>
        type === "set_event_filter"
          ? { id, type: "response", command: type, success: false, error: "Unknown command" }
          : undefined,
    });
    const connection = yield* makeOmpConnection({
      command: "omp",
      args: [],
      env: {},
      cwd: "/",
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
    assert.containSubset(fake.requestsOf("set_event_filter"), [
      { events: null, messageUpdates: "delta" },
    ]);
    assert.containSubset(yield* connection.request({ type: "get_state" }), { isStreaming: false });
  }).pipe(Effect.scoped),
);

it("reassembles split UTF-8 and preserves frame order across stdout reads", () => {
  const decode = makeOmpDecoder();
  const event = { type: "message_update", text: "Türkçe\u2028text" };
  const bytes = Buffer.from(JSON.stringify(event));
  const split = bytes.indexOf("ü") + 1;
  const frames = [bytes.subarray(0, split), bytes.subarray(split)].map((part, index) =>
    JSON.stringify({
      type: "rpc_chunk",
      chunkId: "chunk",
      byteLength: bytes.length,
      count: 2,
      index,
      data: part.toString("base64"),
    }),
  );
  const stream = Buffer.from(
    [...frames, JSON.stringify({ type: "session_settled" }), ""].join("\n"),
  );
  assert.deepEqual(decode(stream.subarray(0, 11)), []);
  assert.deepEqual(decode(stream.subarray(11)), [event, { type: "session_settled" }]);
});

it("rejects interleaving, missing bytes and oversized reassembly before delivering a terminal", () => {
  const first = {
    type: "rpc_chunk",
    chunkId: "a",
    index: 0,
    count: 2,
    byteLength: 8,
    data: "YWJj",
  };
  const line = (frame: unknown) => Buffer.from(`${JSON.stringify(frame)}\n`);
  for (const next of [
    { type: "session_settled" },
    first,
    { ...first, index: 1 },
    { ...first, chunkId: "b", index: 1 },
  ]) {
    const decode = makeOmpDecoder();
    decode(line(first));
    assert.throws(() => decode(line(next)));
  }
  assert.throws(() => makeOmpDecoder()(line({ ...first, byteLength: 2 ** 31 })));
});
