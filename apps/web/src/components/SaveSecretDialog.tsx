import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import {
  formatSavedSecretMention,
  maskSecret,
  savedSecretName,
} from "@t3tools/shared/savedSecrets";
import * as Redacted from "effect/Redacted";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { serverEnvironment } from "../state/server";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { SecretTextarea } from "./settings/SecretInput";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";

/** Hands a value to the agent's own secret store. Mount it per value, keyed, so none outlives its question. */
export function SaveSecretDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly suggestedName: string;
  /** The credential found in a paste; without one the dialog asks for the value. */
  readonly pastedValue?: string | undefined;
  readonly onSaved: (name: string) => void;
  readonly onKeepAsText?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const [rawName, setRawName] = useState(props.suggestedName);
  const [typedValue, setTypedValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = useAtomCommand(serverEnvironment.saveProviderSecret, { reportFailure: false });
  const saved = useEnvironmentQuery(
    serverEnvironment.providerSecrets({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  ).data;
  const name = savedSecretName(rawName);
  const value = props.pastedValue ?? typedValue;
  const replaces = saved?.secrets.some((secret) => secret.name === name) === true;

  const submit = async () => {
    if (saving || name === "" || value === "") return;
    setSaving(true);
    setError(null);
    const result = await save({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, name, value: Redacted.make(value) },
    });
    setSaving(false);
    if (result._tag === "Success") {
      props.onSaved(name);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not save the secret.`,
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {props.pastedValue === undefined ? gt`Add a secret` : gt`Save this as a secret?`}
          </DialogTitle>
          <DialogDescription>
            {props.pastedValue === undefined ? (
              <T>The agent stores the value and can use it. It never appears in a chat.</T>
            ) : (
              <T>
                What you pasted looks like a credential. As a secret, the agent can still use it,
                but the value stays out of this chat.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {props.pastedValue === undefined ? null : (
              <code className="truncate rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs">
                {maskSecret(props.pastedValue)}
              </code>
            )}
            <label className="grid gap-1.5 text-sm">
              <T>Name</T>
              <Input
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={64}
                value={rawName}
                disabled={saving}
                onChange={(event) => {
                  setRawName(event.target.value);
                  setError(null);
                }}
              />
            </label>
            {props.pastedValue === undefined ? (
              <label className="grid gap-1.5 text-sm">
                <T>Value</T>
                <SecretTextarea
                  value={typedValue}
                  disabled={saving}
                  onChange={(event) => setTypedValue(event.target.value)}
                />
              </label>
            ) : null}
            <div className="grid gap-1 text-xs text-muted-foreground">
              {name === "" ? null : (
                <p>
                  {replaces
                    ? gt`Replaces the saved secret ${{ mention: formatSavedSecretMention(name) }}.`
                    : gt`Use it in a message as ${{ mention: formatSavedSecretMention(name) }}.`}
                </p>
              )}
              {saved?.encrypted === false ? (
                <p>
                  <T>The agent found no system keychain, so it stores the value unencrypted.</T>
                </p>
              ) : null}
            </div>
          </form>
          {error === null ? null : (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {error}
            </p>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {props.onKeepAsText === undefined ? (
            <Button variant="outline" disabled={saving} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
          ) : (
            <Button variant="outline" disabled={saving} onClick={props.onKeepAsText}>
              <T>Keep as text</T>
            </Button>
          )}
          <Button type="submit" form={formId} disabled={saving || name === "" || value === ""}>
            {replaces ? gt`Replace secret` : gt`Save secret`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
