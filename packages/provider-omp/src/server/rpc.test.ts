import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeFakeOmp } from "./fakeOmp.testkit.ts";
import { makeOmpConnection, makeOmpDecoder, ompExitReason } from "./rpc.ts";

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

it("shows only the hidden values that T3's extension names as folder names", () => {
  const decode = makeOmpDecoder();
  const read = (...frames: ReadonlyArray<unknown>) =>
    decode(Buffer.from(frames.map((frame) => `${JSON.stringify(frame)}\n`).join("")));
  const output = {
    type: "tool_execution_end",
    result: { content: [{ type: "text", text: "/work/$$FOLDER1:L$$ $$KEY2:M$$" }] },
  };
  assert.deepEqual(read(output), [output]);
  const names = {
    type: "extension_ui_request",
    method: "setStatus",
    statusKey: "t3-folder-names",
    statusText: JSON.stringify({ "FOLDER1:L": 'my "app"' }),
  };
  assert.deepEqual(read(names, output, names, output), [
    { ...output, result: { content: [{ type: "text", text: '/work/my "app" $$KEY2:M$$' }] } },
    { ...output, result: { content: [{ type: "text", text: '/work/my "app" $$KEY2:M$$' }] } },
  ]);
});

it("explains why omp ended without a secret, also one that its cut output begins inside", () => {
  const key = `ghp_${"a1B2".repeat(9)}`;
  assert.equal(
    ompExitReason(1, `error: no shell in /home/me/app\ntoken ${key}\n`, "/home/me"),
    "omp exited with code 1:\nerror: no shell in ~/app\ntoken [redacted]",
  );
  const cut = `${key.slice(10)} rest of the line\n${"x".repeat(4096)}`.slice(0, 4096);
  assert.notInclude(ompExitReason(1, cut, "/home/me"), key.slice(10));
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
