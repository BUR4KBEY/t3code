import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import {
  formatSavedSecretMention,
  maskSecret,
  type PastedSecret,
  savedSecretName,
} from "@t3tools/shared/savedSecrets";
import { T3UIKit } from "app-t3uikit";
import * as Redacted from "effect/Redacted";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { renderRoot, Text, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { RequestError, RequestField, RequestNote } from "./RequestCards.tsx";

export type SaveSecretAnswer = { readonly name: string } | "text" | "cancel";

/** What the sheet shows. The value itself stays with the question that opened it. */
interface SheetTarget {
  readonly session: number;
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly maskedValue: string;
  readonly name: string;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onSave: (name: string) => void;
  readonly onAnswer: (answer: SaveSecretAnswer) => void;
}

const sheetTargetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

interface SaveSecretQuestion {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly secret: PastedSecret;
}

let lastQuestion: Promise<unknown> = Promise.resolve();

/**
 * Asks whether to save a pasted credential, and saves it. Resolves once the sheet is gone; closing
 * it cancels, except that a save still running then decides. One question shows at a time.
 */
export function askToSaveSecret(question: SaveSecretQuestion): Promise<SaveSecretAnswer> {
  const answer = lastQuestion.then(() => ask(question));
  lastQuestion = answer.catch(() => undefined);
  return answer;
}

function ask({ environmentId, instanceId, secret }: SaveSecretQuestion): Promise<SaveSecretAnswer> {
  return new Promise((resolve) => {
    let answer: SaveSecretAnswer = "cancel";
    let open = false;
    const finish = () => {
      appAtomRegistry.set(sheetTargetAtom, null);
      resolve(answer);
    };
    const close = (next: SaveSecretAnswer) => {
      answer = next;
      if (open) uikit().dismissSheet();
      else finish();
    };
    const update = (patch: Pick<SheetTarget, "name" | "saving" | "error">) => {
      target = { ...target, ...patch };
      appAtomRegistry.set(sheetTargetAtom, target);
    };
    const save = async (name: string) => {
      update({ name, saving: true, error: null });
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.saveProviderSecret,
        { environmentId, input: { instanceId, name, value: Redacted.make(secret.value) } },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Success") {
        target = { ...target, saving: false };
        close({ name });
        return;
      }
      update({
        name,
        saving: false,
        error:
          (isAtomCommandInterrupted(result)
            ? null
            : errorDisplayMessage(squashAtomCommandFailure(result), mNow)) ??
          mNow(msg("Could not save the secret. Try again.")),
      });
      // Closed while saving: the value would be lost without a word.
      if (!open) present();
    };
    const present = () => {
      open = true;
      sheet ??= createSheet();
      uikit().presentSheet(
        sheet,
        mNow(msg("Save this as a secret?")),
        "",
        () => {},
        () => {
          open = false;
          if (!target.saving) finish();
        },
      );
    };
    let target: SheetTarget = {
      session: ++sessions,
      environmentId,
      instanceId,
      maskedValue: maskSecret(secret.value),
      name: secret.suggestedName,
      saving: false,
      error: null,
      onSave: (name) => void save(name),
      onAnswer: close,
    };
    appAtomRegistry.set(sheetTargetAtom, target);
    present();
  });
}

function createSheet(): ViewController {
  const controller = new ViewController();
  renderRoot(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SheetContent />
    </RegistryContext.Provider>,
    controller,
  );
  return controller;
}

function SheetContent() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : <SaveSecretForm key={target.session} target={target} />;
}

function SaveSecretForm(props: { readonly target: SheetTarget }) {
  const theme = useTheme();
  const m = useMessages();
  const { target } = props;
  const [typedName, setTypedName] = useState(target.name);
  const saved = useAtomValue(
    serverEnvironment.providerSecrets({
      environmentId: target.environmentId,
      input: { instanceId: target.instanceId },
    }),
  );
  const name = savedSecretName(typedName);
  const replaces =
    AsyncResult.getOrElse(saved, () => null)?.secrets.some((entry) => entry.name === name) === true;
  // Until the list is in, saving could replace a secret without saying so.
  const checking = AsyncResult.isInitial(saved) || saved.waiting;
  return (
    <ScrollPage
      lazy
      gap={16}
      paddingTop={20}
      paddingBottom={20}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
        {target.maskedValue}
      </Text>
      <Text fontSize={14} lineHeight={20} color={theme.muted}>
        {m(
          msg(
            "What you pasted looks like a credential. As a secret, the agent can still use it, but the value stays out of this chat.",
          ),
        )}
      </Text>
      <RequestField
        placeholder={m(msg("Name"))}
        defaultValue={target.name}
        editable={!target.saving}
        onChange={setTypedName}
      />
      {replaces ? (
        <RequestNote>
          {m(msg`Saving replaces the saved secret ${{ mention: formatSavedSecretMention(name) }}.`)}
        </RequestNote>
      ) : null}
      <RequestError message={target.error} />
      <Button
        label={m(msg("Save secret"))}
        tone="primary"
        fullWidth
        disabled={target.saving || checking || name === ""}
        onPress={() => target.onSave(name)}
      />
      <Button
        label={m(msg("Keep as text"))}
        tone="secondary"
        fullWidth
        disabled={target.saving}
        onPress={() => target.onAnswer("text")}
      />
      <Button
        label={m(msg("Cancel"))}
        tone="secondary"
        fullWidth
        disabled={target.saving}
        onPress={() => target.onAnswer("cancel")}
      />
    </ScrollPage>
  );
}
