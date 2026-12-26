import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type SecretLifetime,
  secretLifetimes,
  secretLimits,
  secretNameConflict,
  secretThreadOnly,
} from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  formatSavedSecretMention,
  maskSecret,
  savedSecretName,
} from "@t3tools/shared/savedSecrets";
import * as Redacted from "effect/Redacted";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useDeadlinePassed } from "../hooks/useDeadline";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";

/** Hands a value to the agent's own secret store. Mount it per value, keyed, so none outlives its question. */
export function SaveSecretDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  /** The chat it was opened from, which can keep the secret to itself. */
  readonly threadId?: ThreadId | undefined;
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
  const [lifetime, setLifetime] = useState<SecretLifetime>(secretLifetimes[0]);
  const [threadOnly, setThreadOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = useAtomCommand(serverEnvironment.saveProviderSecret, { reportFailure: false });
  const listing = useEnvironmentQuery(
    serverEnvironment.providerSecrets({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const saved = listing.data;
  const name = savedSecretName(rawName);
  const value = props.pastedValue ?? typedValue;
  const temporary = secretLimits(lifetime, threadOnly ? props.threadId : undefined);
  const temporarySupported = saved?.temporarySupported === true;
  // A server without support would drop the limit and keep the secret for good.
  const limitsUnavailable =
    (threadOnly && props.threadId === undefined) ||
    (temporary !== undefined && !temporarySupported);
  const sameName = saved?.secrets.find((secret) => secret.name === name);
  const sameNameExpired = useDeadlinePassed(
    sameName?.expiresAt === undefined ? null : Date.parse(sameName.expiresAt),
  );
  const nameTaken = sameName !== undefined && !sameNameExpired;
  const conflicts =
    nameTaken &&
    (temporary !== undefined ||
      sameName.expiresAt !== undefined ||
      sameName.threadId !== undefined);
  const replaces = nameTaken && !conflicts;
  const blocked = saving || !saved || name === "" || value === "" || conflicts || limitsUnavailable;
  const problem =
    error ??
    (conflicts
      ? m(secretNameConflict)
      : limitsUnavailable || (!saved && !listing.isPending)
        ? gt`Temporary secrets are not available right now.`
        : null);

  const submit = async () => {
    if (blocked) return;
    setSaving(true);
    setError(null);
    const result = await save({
      environmentId: props.environmentId,
      input: {
        instanceId: props.instanceId,
        name,
        value: Redacted.make(value),
        ...(temporary === undefined ? {} : { temporary }),
      },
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
            {temporarySupported || temporary !== undefined ? (
              <div className="grid gap-1.5 text-sm">
                <label htmlFor={`${formId}-lifetime`}>
                  <T context="how long a saved secret is kept">Lifetime</T>
                </label>
                <Select
                  value={lifetime.id}
                  disabled={saving}
                  items={secretLifetimes.map((choice) => ({
                    value: choice.id,
                    label: m(choice.label),
                  }))}
                  onValueChange={(next) => {
                    const choice = secretLifetimes.find((item) => item.id === next);
                    if (choice === undefined) return;
                    setLifetime(choice);
                    setError(null);
                  }}
                >
                  <SelectTrigger id={`${formId}-lifetime`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {secretLifetimes.map((choice) => (
                      <SelectItem key={choice.id} value={choice.id}>
                        {m(choice.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            {props.threadId !== undefined && (temporarySupported || threadOnly) ? (
              <label className="flex items-center justify-between gap-3 text-sm">
                {m(secretThreadOnly)}
                <Switch
                  size="sm"
                  checked={threadOnly}
                  disabled={saving}
                  onCheckedChange={(checked) => {
                    setThreadOnly(checked);
                    setError(null);
                  }}
                />
              </label>
            ) : null}
            <div className="grid gap-1 text-xs text-muted-foreground">
              {name === "" || conflicts ? null : (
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
          {problem === null ? null : (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {problem}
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
          <Button type="submit" form={formId} disabled={blocked}>
            {replaces ? gt`Replace secret` : gt`Save secret`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
