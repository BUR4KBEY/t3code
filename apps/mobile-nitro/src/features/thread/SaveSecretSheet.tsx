import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type SecretLifetime,
  secretLifetimes,
  secretLimits,
  secretNameConflict,
  secretThreadOnly,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSecretLimits } from "@t3tools/contracts/providerSecrets";
import {
  formatSavedSecretMention,
  maskSecret,
  type PastedSecret,
  savedSecretName,
} from "@t3tools/shared/savedSecrets";
import { T3UIKit } from "app-t3uikit";
import * as Redacted from "effect/Redacted";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ToggleRow } from "../settings/controls.tsx";
import { RequestError, RequestField, RequestNote } from "./RequestCards.tsx";

export type SaveSecretAnswer = { readonly name: string } | "text" | "cancel";

/** What the sheet shows. The value itself stays with the question that opened it. */
interface SheetTarget {
  readonly session: number;
  /** The composer's thread, which can keep the secret to itself. */
  readonly threadRef: ScopedThreadRef;
  readonly instanceId: ProviderInstanceId;
  readonly maskedValue: string;
  readonly name: string;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onSave: (name: string, temporary: ProviderSecretLimits) => void;
  readonly onAnswer: (answer: SaveSecretAnswer) => void;
}

const sheetTargetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

interface SaveSecretQuestion {
  readonly threadRef: ScopedThreadRef;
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

function ask({ threadRef, instanceId, secret }: SaveSecretQuestion): Promise<SaveSecretAnswer> {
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
    const save = async (name: string, temporary: ProviderSecretLimits) => {
      update({ name, saving: true, error: null });
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.saveProviderSecret,
        {
          environmentId: threadRef.environmentId,
          input: {
            instanceId,
            name,
            value: Redacted.make(secret.value),
            ...(temporary === undefined ? {} : { temporary }),
          },
        },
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
      threadRef,
      instanceId,
      maskedValue: maskSecret(secret.value),
      name: secret.suggestedName,
      saving: false,
      error: null,
      onSave: (name, temporary) => void save(name, temporary),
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
  const [lifetime, setLifetime] = useState<SecretLifetime>(secretLifetimes[0]);
  const [threadOnly, setThreadOnly] = useState(false);
  const temporary = secretLimits(lifetime, threadOnly ? target.threadRef.threadId : undefined);
  const [openedAt] = useState(() => Date.now());
  const savedAtom = serverEnvironment.providerSecrets({
    environmentId: target.threadRef.environmentId,
    input: { instanceId: target.instanceId },
  });
  const saved = useAtomValue(savedAtom);
  const list = AsyncResult.getOrElse(saved, () => null);
  const name = savedSecretName(typedName);
  const existing = list?.secrets.find(
    (entry) =>
      entry.name === name &&
      (entry.expiresAt === undefined || Date.parse(entry.expiresAt) > openedAt),
  );
  const conflicts =
    existing !== undefined &&
    (temporary !== undefined ||
      existing.expiresAt !== undefined ||
      existing.threadId !== undefined);
  const temporarySupported = list?.temporarySupported === true;
  // Until the list is in, saving could replace a secret, or keep this one for good, without saying so.
  const checking = AsyncResult.isInitial(saved) || saved.waiting;
  const listError =
    saved._tag === "Failure" && list === null && !checking
      ? (errorDisplayMessage(squashAtomCommandFailure(saved), m) ??
        m(msg("Could not save the secret. Try again.")))
      : null;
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
      {temporarySupported || temporary !== undefined ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 48,
            paddingLeft: 14,
            paddingRight: 14,
            borderWidth: 1,
          }}
          style={{
            background: theme.inputBackground,
            cornerRadius: 16,
            borderColor: theme.inputBorder,
          }}
        >
          <Text fontSize={16} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
            {m(lifetime.label)}
          </Text>
          <Icon name="chevron.up.chevron.down" size={12} color={theme.tertiary} />
          {target.saving ? null : (
            <MenuOverlay
              accessibilityTitle={m(lifetime.label)}
              items={secretLifetimes.map((choice) => ({
                id: choice.id,
                title: m(choice.label),
                group: "",
                on: choice.id === lifetime.id,
                disabled: choice.temporary !== undefined && !temporarySupported,
              }))}
              onSelect={(id) => {
                const choice = secretLifetimes.find((candidate) => candidate.id === id);
                if (choice !== undefined) setLifetime(choice);
              }}
            />
          )}
        </View>
      ) : null}
      {temporarySupported || threadOnly ? (
        <ToggleRow
          title={m(secretThreadOnly)}
          value={threadOnly}
          disabled={target.saving}
          onChange={setThreadOnly}
        />
      ) : null}
      {existing !== undefined && !conflicts ? (
        <RequestNote>
          {m(msg`Saving replaces the saved secret ${{ mention: formatSavedSecretMention(name) }}.`)}
        </RequestNote>
      ) : null}
      <RequestError message={conflicts ? m(secretNameConflict) : (listError ?? target.error)} />
      {listError === null ? (
        <Button
          label={m(msg("Save secret"))}
          tone="primary"
          fullWidth
          disabled={
            target.saving ||
            checking ||
            name === "" ||
            conflicts ||
            (temporary !== undefined && !temporarySupported)
          }
          onPress={() => target.onSave(name, temporary)}
        />
      ) : (
        <Button
          label={m(msg("Try again"))}
          tone="primary"
          fullWidth
          onPress={() => appAtomRegistry.refresh(savedAtom)}
        />
      )}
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
