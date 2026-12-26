import { useAtomValue } from "@effect/atom-react";
import {
  type SecretLifetime,
  secretLifetimes,
  secretLimits,
  secretNameConflict,
  secretThreadOnly,
} from "@t3tools/client-runtime/secret-request";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSecretLimits } from "@t3tools/contracts/providerSecrets";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  formatSavedSecretMention,
  type HeldSecretsEdit,
  holdInsertedSecrets,
  maskSecret,
  type PastedSecret,
  savedSecretName,
} from "@t3tools/shared/savedSecrets";
import * as Redacted from "effect/Redacted";
import { getMessages, msg } from "gt-react-native";
import { useRef, useState } from "react";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  getComposerDraftSnapshot,
  insertComposerDraftSecret,
  updateComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { editAnswersSecretRequest } from "./SecretRequestCard";

const quiet = { reportFailure: false, reportDefect: false } as const;

type Answer =
  | { readonly type: "save"; readonly name: string }
  | { readonly type: "text" }
  | { readonly type: "cancel" };

function promptForSecret(
  secret: PastedSecret,
  name: string,
  notice: string | null,
  m: MessageResolver,
): Promise<Answer> {
  return new Promise((resolve) =>
    Dialog.prompt({
      title: m(msg("Save this as a secret?")),
      message: [
        ...(notice === null ? [] : [notice]),
        maskSecret(secret.value),
        m(
          msg(
            "What you pasted looks like a credential. As a secret, the agent can still use it, but the value stays out of this chat.",
          ),
        ),
      ].join("\n\n"),
      initialValue: name,
      confirmText: m(msg("Save secret")),
      onConfirm: (typed) => resolve({ type: "save", name: typed }),
      alternate: {
        text: m(msg("Keep as text")),
        onPress: () => resolve({ type: "text" }),
      },
      onCancel: () => resolve({ type: "cancel" }),
    }),
  );
}

async function promptForLimits(threadId: ThreadId, m: MessageResolver) {
  const duration = Promise.withResolvers<SecretLifetime | null>();
  Dialog.choose(
    m(msg("Lifetime")),
    secretLifetimes.map((choice) => ({
      text: m(choice.label),
      onPress: () => duration.resolve(choice),
    })),
    () => duration.resolve(null),
  );
  const lifetime = await duration.promise;
  if (lifetime === null) return null;
  const scope = Promise.withResolvers<ProviderSecretLimits | null>();
  Dialog.choose(
    m(msg("Available in")),
    [
      { text: m(msg("All threads")), onPress: () => scope.resolve(secretLimits(lifetime)) },
      { text: m(secretThreadOnly), onPress: () => scope.resolve(secretLimits(lifetime, threadId)) },
    ],
    () => scope.resolve(null),
  );
  return scope.promise;
}

/** Asks until the credential is saved, kept or dropped; a failed save asks again with its reason. */
async function settleSecret(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly secret: PastedSecret;
}): Promise<{ readonly savedName: string | null; readonly threadOnly: boolean } | null> {
  const { environmentId, instanceId, threadId, secret } = input;
  const m = await getMessages();
  const listSecrets = () =>
    executeAtomQuery(
      appAtomRegistry,
      serverEnvironment.providerSecrets({ environmentId, input: { instanceId } }),
      // A cached list can miss a secret another client saved, and saving over it needs a warning.
      { ...quiet, refresh: true },
    );
  let listing = listSecrets();
  let name = secret.suggestedName;
  let notice: string | null = null;
  let replacing: string | null = null;
  for (;;) {
    const answer = await promptForSecret(secret, name, notice, m);
    if (answer.type === "cancel") return null;
    if (answer.type === "text") return { savedName: null, threadOnly: false };
    name = savedSecretName(answer.name);
    if (name === "") {
      name = secret.suggestedName;
      notice = m(msg("Enter a name with letters or numbers."));
      continue;
    }
    const listed = await listing;
    // Without the list, a save could replace a secret or keep this one for good unasked.
    if (listed._tag !== "Success") {
      notice = formatEnvironmentQueryError(listed.cause, m);
      listing = listSecrets();
      continue;
    }
    const existing = listed.value.secrets.find(
      (saved) =>
        saved.name === name &&
        (saved.expiresAt === undefined || Date.parse(saved.expiresAt) > Date.now()),
    );
    if (existing?.expiresAt !== undefined || existing?.threadId !== undefined) {
      notice = m(secretNameConflict);
      continue;
    }
    let temporary: ProviderSecretLimits;
    // A confirmed replacement was already chosen to be permanent.
    if (replacing !== name) {
      if (listed.value.temporarySupported === true) {
        const limits = await promptForLimits(threadId, m);
        if (limits === null) return null;
        temporary = limits;
      }
      if (existing !== undefined) {
        if (temporary === undefined) {
          replacing = name;
          notice = m(
            msg`Saving replaces the saved secret ${{ mention: formatSavedSecretMention(name) }}.`,
          );
        } else {
          notice = m(secretNameConflict);
        }
        continue;
      }
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.saveProviderSecret,
      {
        environmentId,
        input: {
          instanceId,
          name,
          value: Redacted.make(secret.value),
          ...(temporary === undefined ? {} : { temporary }),
        },
      },
      quiet,
    );
    if (result._tag === "Success") {
      return {
        savedName: name,
        threadOnly: temporary?.threadId !== undefined,
      };
    }
    notice = formatEnvironmentQueryError(result.cause, m);
  }
}

interface HeldPaste {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly draftKey: string;
  readonly held: HeldSecretsEdit;
}

let lastPaste: Promise<unknown> = Promise.resolve();

/** One paste at a time: on Android a second dialog would cancel the first and lose its value. */
function settleInTurn(paste: HeldPaste): Promise<void> {
  const settled = lastPaste.then(() => settleHeldSecrets(paste));
  lastPaste = settled.catch(() => undefined);
  return settled;
}

async function settleHeldSecrets(input: HeldPaste): Promise<void> {
  const { held, draftKey, ...target } = input;
  for (const { secret, at } of held.secrets) {
    const settled = await settleSecret({ ...target, secret });
    if (settled === null) continue;
    insertComposerDraftSecret(draftKey, secret, settled.savedName, {
      text: held.text,
      start: at,
      end: at,
    });
    // A new task otherwise gets another thread id each time its draft opens.
    if (settled.threadOnly && isNewTaskDraftKey(draftKey)) {
      updateComposerDraftSettings(draftKey, { threadId: target.threadId });
    }
  }
}

/** Keeps a pasted credential out of the draft while asking whether to save it as a secret. */
export function useSecretPaste(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftKey: string;
  readonly provider: ServerProvider | null;
  /** The user can answer this thread's secret requests. */
  readonly canFill: boolean;
}) {
  const { environmentId, threadId, draftKey, provider } = input;
  const canSave = useAtomValue(serverEnvironment.saveProviderSecret.permissionAtom(environmentId));
  const instanceId = provider?.savedSecrets === true && canSave ? provider.instanceId : null;
  const [heldDrafts, setHeldDrafts] = useState<ReadonlyArray<string>>([]);
  const heldValues = useRef(new Set<string>());

  const holdSecrets = (text: string, selection: ComposerEditorSelection) => {
    if (instanceId === null) return null;
    const previous = getComposerDraftSnapshot(draftKey).text;
    const held = holdInsertedSecrets(previous, text, selection);
    if (held === null) return null;
    // Native reports one paste as a caret move and an edit; the second must not ask again.
    if (held.secrets.every(({ secret }) => heldValues.current.has(secret.value))) return held;
    // `useSecurePastedKeys` gives this key to the agent's request.
    if (input.canFill && editAnswersSecretRequest(environmentId, threadId, previous, text)) {
      return null;
    }
    for (const { secret } of held.secrets) heldValues.current.add(secret.value);
    setHeldDrafts((keys) => [...keys, draftKey]);
    void settleInTurn({ environmentId, instanceId, threadId, draftKey, held }).finally(() => {
      for (const { secret } of held.secrets) heldValues.current.delete(secret.value);
      setHeldDrafts((keys) => keys.filter((_, index) => index !== keys.indexOf(draftKey)));
    });
    return held;
  };

  return {
    /** The edit without its credentials, which are being asked about; null when it adds none. */
    holdSecrets,
    /** Whether this draft is missing text that an answer or a save will put back. */
    isHolding: heldDrafts.includes(draftKey),
    /** `isHolding` before a render can show it, for any draft this composer had. */
    hasHeld: () => heldValues.current.size > 0,
  };
}
