import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSecretSaveInput, ProviderSecretsError } from "@t3tools/contracts/providerSecrets";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { layerEmpty, ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { layer, ProviderSecrets } from "./ProviderSecrets.ts";

const instanceId = ProviderInstanceId.make("omp");
const threadId = ThreadId.make("owner");
const other = ThreadId.make("other");
const value = Redacted.make("test-credential");
const decodeSave = Schema.decodeEffect(ProviderSecretSaveInput);

function harness() {
  const vault = new Set(["permanent"]);
  const list = Effect.sync(() => ({
    encrypted: true,
    secrets: [...vault].map((name) => ({ name, updatedAt: "2026-01-01T00:00:00.000Z" })),
  }));
  const secrets: NonNullable<ProviderInstance["secrets"]> = {
    list,
    save: ({ name }) => Effect.sync(() => vault.add(name)).pipe(Effect.andThen(list)),
    remove: (name) =>
      Effect.suspend(() =>
        vault.delete(name) ? list : new ProviderSecretsError({ message: "Missing" }),
      ),
  };
  const services = layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.effect(
        ProviderInstanceRegistry,
        Effect.map(ProviderInstanceRegistry, (empty) => ({
          ...empty,
          getInstance: () => Effect.succeed({ secrets } as ProviderInstance),
        })),
      ).pipe(Layer.provide(layerEmpty)),
    ),
  );
  return { vault, services };
}

it.effect(
  "only the owning thread can grant a temporary secret, even by typing the vault name",
  () => {
    const { vault, services } = harness();
    return Effect.gen(function* () {
      const api = yield* ProviderSecrets;
      const input = { instanceId, name: "deploy", value, temporary: { threadId } };
      const saved = yield* api.save(input);
      assert.deepEqual(
        saved.secrets.map((entry) => entry.name),
        ["permanent", "deploy"],
      );
      const alias = [...vault].find((name) => name !== "permanent")!;
      assert.notEqual(alias, "deploy");
      assert.equal(
        yield* api.resolve(instanceId, threadId, "KEY=@s:deploy @s:permanent"),
        `KEY=@s:${alias} @s:permanent`,
      );
      yield* api.resolve(instanceId, other, "@s:deploy").pipe(Effect.flip);
      yield* api.resolve(instanceId, other, `@s:${alias}`).pipe(Effect.flip);
      yield* api.save({ ...input, name: "permanent" }).pipe(Effect.flip);
      yield* api.save({ instanceId, name: "deploy", value }).pipe(Effect.flip);
      yield* api.save({ ...input, name: Redacted.value(value) }).pipe(Effect.flip);
      yield* api.save({ ...input, name: "scoped", temporary: { threadId, ttlHours: 24 } });
      assert.isTrue(yield* api.hasThreadSecrets(threadId));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
      VALUES ('archive', 'thread', ${threadId}, 1, 'thread.archived', '2026-01-01T00:00:00Z', 'user', '{}', '{}', 2)`;
      yield* api.resolve(instanceId, threadId, "@s:deploy").pipe(Effect.flip);
      yield* api.resolve(instanceId, threadId, "@s:scoped").pipe(Effect.flip);
      yield* TestClock.adjust("1 minute");
      assert.deepEqual([...vault], ["permanent"]);
      assert.isFalse(yield* api.hasThreadSecrets(threadId));
    }).pipe(Effect.provide(services));
  },
);

it.effect("a timed thread secret stays private and expires even while its thread is open", () => {
  const { vault, services } = harness();
  return Effect.gen(function* () {
    const api = yield* ProviderSecrets;
    const input = yield* decodeSave({
      instanceId,
      name: "scoped",
      value: Redacted.value(value),
      temporary: { threadId, ttlHours: 1 },
    });
    yield* TestClock.adjust("1 second");
    yield* api.save(input);
    const mention = yield* api.resolve(instanceId, threadId, "@s:scoped");
    assert.isTrue(vault.has(mention.slice(3)));
    yield* api.resolve(instanceId, other, "@s:scoped").pipe(Effect.flip);
    yield* TestClock.adjust("1 hour");
    yield* api.resolve(instanceId, threadId, "@s:scoped").pipe(Effect.flip);
    yield* TestClock.adjust("1 minute");
    assert.deepEqual([...vault], ["permanent"]);
  }).pipe(Effect.provide(services));
});

it.effect(
  "timed secrets cross threads, expire on the server clock and can be revoked early",
  () => {
    const { vault, services } = harness();
    return Effect.gen(function* () {
      const api = yield* ProviderSecrets;
      yield* api.save({ instanceId, name: "hour", value, temporary: { ttlHours: 1 } });
      yield* api.save({ instanceId, name: "day", value, temporary: { ttlHours: 24 } });
      const mention = yield* api.resolve(instanceId, other, "@s:hour");
      assert.isTrue(vault.has(mention.slice(3)));
      yield* TestClock.adjust("1 hour");
      assert.isFalse(vault.has(mention.slice(3)));
      assert.deepEqual(
        (yield* api.list(instanceId)).secrets.map((entry) => entry.name),
        ["permanent", "day"],
      );
      yield* api.remove({ instanceId, name: "day" });
      assert.deepEqual([...vault], ["permanent"]);
      yield* TestClock.adjust("1 second");
      const input = { instanceId, name: "retry", value, temporary: { ttlHours: 1 } } as const;
      yield* api.save(input);
      const first = yield* api.resolve(instanceId, threadId, "@s:retry");
      yield* TestClock.adjust("1 hour");
      yield* api.resolve(instanceId, threadId, "@s:retry").pipe(Effect.flip);
      yield* api.save(input);
      assert.isFalse(vault.has(first.slice(3)));
      assert.notEqual(yield* api.resolve(instanceId, threadId, "@s:retry"), first);
    }).pipe(Effect.provide(services));
  },
);
