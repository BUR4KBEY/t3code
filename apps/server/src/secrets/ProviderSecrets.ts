import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProviderSecretRemoveInput,
  type ProviderSecretSaveInput,
  ProviderSecretsError,
  type ProviderSecretsResult,
} from "@t3tools/contracts/providerSecrets";
import { findPastedSecret, savedSecretName } from "@t3tools/shared/savedSecrets";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";

interface TemporarySecret {
  readonly instance_id: ProviderInstanceId;
  readonly name: string;
  readonly alias: string;
  readonly thread_id: ThreadId | null;
  readonly expires_at: number | null;
  readonly expired: number;
}

// Only T3 translates a temporary name to an agent grant. A typed @s:name in another
// thread must not work just because both sessions share the same agent vault.
// omp accepts a digest with a file extension but rejects arbitrary high-entropy names.
const internalName = /^[a-f0-9]{32}\.t3tmp$/;
const mention = /(^|[\s"'`(<=])@s:([a-z0-9][a-z0-9._-]{0,63})(?![a-z0-9._-])/g;
const storageError = () =>
  new ProviderSecretsError({ message: "Could not access temporary secrets." });

export class ProviderSecrets extends Context.Service<
  ProviderSecrets,
  {
    readonly list: (
      id: ProviderInstanceId,
    ) => Effect.Effect<ProviderSecretsResult, ProviderSecretsError>;
    readonly save: (
      input: typeof ProviderSecretSaveInput.Type,
    ) => Effect.Effect<ProviderSecretsResult, ProviderSecretsError>;
    readonly remove: (
      input: typeof ProviderSecretRemoveInput.Type,
    ) => Effect.Effect<ProviderSecretsResult, ProviderSecretsError>;
    readonly resolve: (
      id: ProviderInstanceId,
      thread: ThreadId,
      text: string,
    ) => Effect.Effect<string, ProviderSecretsError>;
    readonly hasThreadSecrets: (thread: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/secrets/ProviderSecrets") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const instances = yield* ProviderInstanceRegistry;
  const lock = yield* Semaphore.make(1);
  yield* sql`CREATE TABLE IF NOT EXISTS temporary_provider_secrets (
    instance_id TEXT NOT NULL, name TEXT NOT NULL, alias TEXT NOT NULL UNIQUE,
    thread_id TEXT, expires_at INTEGER, created_at INTEGER NOT NULL, start_sequence INTEGER NOT NULL,
    PRIMARY KEY (instance_id, name)
  )`.pipe(Effect.orDie);

  const store = Effect.fnUntraced(function* (id: ProviderInstanceId) {
    const secrets = (yield* instances.getInstance(id))?.secrets;
    if (!secrets)
      return yield* new ProviderSecretsError({ message: "This provider does not save secrets." });
    return secrets;
  });

  // An archive followed by a quick reopen still ends the grant. Drafts have no projection yet.
  const rows = Effect.fnUntraced(function* (id?: ProviderInstanceId) {
    const now = yield* Clock.currentTimeMillis;
    return yield* sql<TemporarySecret>`
      SELECT s.*, (s.expires_at IS NOT NULL AND s.expires_at <= ${now})
        OR (s.thread_id IS NOT NULL AND (
          t.archived_at IS NOT NULL OR t.deleted_at IS NOT NULL
          OR (t.thread_id IS NULL AND s.created_at <= ${now - 86_400_000})
          OR EXISTS (SELECT 1 FROM orchestration_events e WHERE e.application_event_version = 2
            AND e.aggregate_kind = 'thread' AND e.stream_id = s.thread_id
            AND e.event_type IN ('thread.archived', 'thread.deleted') AND e.sequence > s.start_sequence)
        )) AS expired
      FROM temporary_provider_secrets s
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      ${id === undefined ? sql`` : sql`WHERE s.instance_id = ${id}`}
    `.pipe(Effect.mapError(storageError));
  });

  const present = Effect.fnUntraced(function* (
    id: ProviderInstanceId,
    result: ProviderSecretsResult,
  ) {
    const grants = yield* rows(id);
    const secrets: Array<ProviderSecretsResult["secrets"][number]> = [];
    for (const secret of result.secrets) {
      if (!internalName.test(secret.name)) {
        secrets.push(secret);
        continue;
      }
      const grant = grants.find((entry) => entry.alias === secret.name);
      if (!grant || grant.expired) continue;
      secrets.push({
        name: grant.name,
        updatedAt: secret.updatedAt,
        ...(grant.thread_id === null ? {} : { threadId: grant.thread_id }),
        ...(grant.expires_at === null
          ? {}
          : { expiresAt: DateTime.formatIso(DateTime.makeUnsafe(grant.expires_at)) }),
      });
    }
    return { ...result, temporarySupported: true, secrets };
  });

  const list = Effect.fn("ProviderSecrets.list")(function* (id: ProviderInstanceId) {
    const secrets = yield* store(id);
    return yield* present(id, yield* secrets.list);
  });

  const revoke = Effect.fnUntraced(function* (grant: TemporarySecret) {
    const secrets = yield* store(grant.instance_id);
    const current = yield* secrets.list;
    const result = current.secrets.some((entry) => entry.name === grant.alias)
      ? yield* secrets.remove(grant.alias)
      : current;
    yield* sql`DELETE FROM temporary_provider_secrets WHERE alias = ${grant.alias}`.pipe(
      Effect.mapError(storageError),
    );
    return result;
  });
  const remove = Effect.fn("ProviderSecrets.remove")(function* ({
    instanceId,
    name,
  }: typeof ProviderSecretRemoveInput.Type) {
    if (internalName.test(name) || savedSecretName(name) !== name)
      return yield* new ProviderSecretsError({ message: "Invalid or reserved secret name." });
    const grant = (yield* rows(instanceId)).find((row) => row.name === name);
    const result = grant ? yield* revoke(grant) : yield* (yield* store(instanceId)).remove(name);
    return yield* present(instanceId, result);
  }, lock.withPermit);

  const save = Effect.fn("ProviderSecrets.save")(function* ({
    instanceId,
    name,
    value,
    temporary,
  }: typeof ProviderSecretSaveInput.Type) {
    if (internalName.test(name) || savedSecretName(name) !== name)
      return yield* new ProviderSecretsError({ message: "Invalid or reserved secret name." });
    const secrets = yield* store(instanceId);
    const grant = (yield* rows(instanceId)).find((row) => row.name === name);
    const remaining = grant?.expired ? yield* revoke(grant) : undefined;
    if (
      (grant && !grant.expired) ||
      (temporary &&
        (remaining ?? (yield* secrets.list)).secrets.some((secret) => secret.name === name))
    ) {
      return yield* new ProviderSecretsError({
        message: "Choose another name or remove the existing secret first.",
      });
    }
    if (!temporary) return yield* present(instanceId, yield* secrets.save({ name, value }));
    // The CLI checks the alias, not the user-visible name.
    const normalized = name.replace(/[^a-z0-9]/g, "");
    const credential = Redacted.value(value)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    if (
      findPastedSecret(name) ||
      (credential &&
        (normalized === credential ||
          (normalized.length >= 8 &&
            (credential.includes(normalized) || normalized.includes(credential)))))
    ) {
      return yield* new ProviderSecretsError({
        message: "The name resembles a secret value. Choose a different name.",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    const { threadId = null, ttlHours } = temporary;
    const expires = ttlHours === undefined ? null : now + ttlHours * 3_600_000;
    // Reserve a unique vault slot as already expired, so even a crash during save leaves cleanup work.
    const [slot] = yield* sql<{ alias: string }>`
      INSERT INTO temporary_provider_secrets (instance_id, name, alias, thread_id, expires_at, created_at, start_sequence)
      VALUES (${instanceId}, ${name}, lower(hex(randomblob(16))) || '.t3tmp', ${threadId}, 0, ${now},
        (SELECT coalesce(max(sequence), 0) FROM orchestration_events)) RETURNING alias
    `.pipe(Effect.mapError(storageError));
    const alias = slot!.alias;
    const result = yield* secrets.save({ name: alias, value });
    yield* sql`UPDATE temporary_provider_secrets SET expires_at = ${expires} WHERE alias = ${alias}`.pipe(
      Effect.mapError(storageError),
    );
    return yield* present(instanceId, result);
  }, lock.withPermit);

  const resolve = Effect.fn("ProviderSecrets.resolve")(function* (
    id: ProviderInstanceId,
    thread: ThreadId,
    text: string,
  ) {
    if (!(yield* instances.getInstance(id))?.secrets) return text;
    if (/@s:[a-f0-9]{32}\.t3tmp/.test(text))
      return yield* new ProviderSecretsError({ message: "Use the saved name of the secret." });
    const grants = yield* rows(id);
    if (grants.length === 0) return text;
    let denied = false;
    const resolved = text.replace(mention, (token, prefix: string, name: string) => {
      const grant = grants.find((row) => row.name === name);
      if (!grant) return token;
      if (grant.expired || (grant.thread_id !== null && grant.thread_id !== thread)) denied = true;
      return `${prefix}@s:${grant.alias}`;
    });
    if (denied)
      return yield* new ProviderSecretsError({
        message: "A temporary secret has expired or belongs to another thread.",
      });
    return resolved;
  });

  const hasThreadSecrets = (thread: ThreadId) =>
    sql`SELECT 1 FROM temporary_provider_secrets WHERE thread_id = ${thread} LIMIT 1`.pipe(
      Effect.match({ onSuccess: (matches) => matches.length > 0, onFailure: () => true }),
    );

  const sweep = Effect.gen(function* () {
    for (const grant of yield* rows()) {
      if (!grant.expired) continue;
      yield* revoke(grant).pipe(
        Effect.catch(() => Effect.logWarning("Could not remove an expired provider secret.")),
      );
    }
  }).pipe(
    lock.withPermit,
    Effect.catch(() => Effect.logWarning("Could not list expired provider secrets.")),
  );
  yield* sweep.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
  return ProviderSecrets.of({ list, save, remove, resolve, hasThreadSecrets });
});

export const layer = Layer.effect(ProviderSecrets, make);
