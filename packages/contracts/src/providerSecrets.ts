import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** Also what `@s:<name>` accepts in a prompt. The first character keeps a name from being a flag. */
export const ProviderSecretName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/),
);

/** Names only: the agent keeps the values, and nothing sends one back. */
export const ProviderSecretsResult = Schema.Struct({
  secrets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      updatedAt: IsoDateTime,
      expiresAt: Schema.optionalKey(IsoDateTime),
      threadId: Schema.optionalKey(ThreadId),
    }),
  ),
  temporarySupported: Schema.optionalKey(Schema.Boolean),
  /** False when the agent could not use the system keychain and stores values unencrypted. */
  encrypted: Schema.Boolean,
});
export type ProviderSecretsResult = typeof ProviderSecretsResult.Type;

export const ProviderSecretsListInput = Schema.Struct({ instanceId: ProviderInstanceId });

export const ProviderSecretSaveInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  name: ProviderSecretName,
  temporary: Schema.optionalKey(
    Schema.Struct({
      threadId: Schema.optionalKey(ThreadId),
      ttlHours: Schema.optionalKey(Schema.Literals([1, 24])),
    }).check(Schema.isMinProperties(1)),
  ),
  value: Schema.RedactedFromValue(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)),
  ),
});

export type ProviderSecretLimits = (typeof ProviderSecretSaveInput.Type)["temporary"];

export const ProviderSecretRemoveInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  name: ProviderSecretName,
});

export class ProviderSecretsError extends Schema.TaggedError<ProviderSecretsError>()(
  "ProviderSecretsError",
  { message: Schema.String },
) {}
