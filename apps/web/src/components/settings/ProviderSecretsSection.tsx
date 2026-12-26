import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSecretsResult } from "@t3tools/contracts/providerSecrets";
import { formatSavedSecretMention } from "@t3tools/shared/savedSecrets";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useClientSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { SaveSecretDialog } from "../SaveSecretDialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function SecretLimit({ secret }: { readonly secret: ProviderSecretsResult["secrets"][number] }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { expiresAt, threadId } = secret;
  const expired = useDeadlinePassed(expiresAt === undefined ? null : Date.parse(expiresAt));
  if (threadId === undefined && expiresAt === undefined) return null;
  return (
    <span className="grid text-end text-xs text-muted-foreground">
      {threadId === undefined ? null : <span>{gt`One thread only`}</span>}
      {expiresAt === undefined ? null : (
        <span>
          {expired
            ? gt`Expired`
            : gt`Expires ${{
                time: formatUpcomingTimestamp(expiresAt, timestampFormat, undefined, undefined, m),
              }}`}
        </span>
      )}
    </span>
  );
}

export function ProviderSecretsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [adding, setAdding] = useState(false);
  const canManage =
    useEnvironmentScope(props.environmentId, AuthProvidersManageScope) && !props.readOnly;
  const query = useEnvironmentQuery(
    serverEnvironment.providerSecrets({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const remove = useAtomCommand(serverEnvironment.removeProviderSecret, { reportFailure: false });

  const removeSecret = async (name: string) => {
    const mention = formatSavedSecretMention(name);
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove ${{ mention }}? The agent can no longer use it, and the value cannot be recovered.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const result = await remove({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, name },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Could not remove ${{ mention }}`,
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };

  return (
    <SettingsSection title={gt`Secrets`}>
      <SettingsRow
        title={gt`Saved secrets`}
        description={
          <>
            <T>
              Type @s: in a message to use one. The agent gets the value; the chat and the model do
              not.
            </T>{" "}
            {query.data?.encrypted === false ? (
              <T>The agent found no system keychain, so it stores the values unencrypted.</T>
            ) : null}
          </>
        }
        status={query.error}
        control={
          <Button size="xs" variant="outline" disabled={!canManage} onClick={() => setAdding(true)}>
            <PlusIcon aria-hidden />
            <T>Add secret</T>
          </Button>
        }
      >
        {query.data && query.data.secrets.length > 0 ? (
          <ul className="mt-3 grid gap-1">
            {query.data.secrets.map((secret) => (
              <li key={secret.name} className="flex items-center justify-between gap-2">
                <code className="min-w-0 truncate font-mono text-xs">
                  {formatSavedSecretMention(secret.name)}
                </code>
                <div className="flex shrink-0 items-center gap-2">
                  <SecretLimit secret={secret} />
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={!canManage}
                    aria-label={gt`Remove ${{ mention: formatSavedSecretMention(secret.name) }}`}
                    onClick={() => void removeSecret(secret.name)}
                  >
                    <Trash2Icon aria-hidden />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </SettingsRow>
      {adding ? (
        <SaveSecretDialog
          environmentId={props.environmentId}
          instanceId={props.instanceId}
          suggestedName=""
          onSaved={() => setAdding(false)}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </SettingsSection>
  );
}
