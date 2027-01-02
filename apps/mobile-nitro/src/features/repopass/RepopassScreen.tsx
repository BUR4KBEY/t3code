import { useAtomValue } from "@effect/atom-react";
import type { RepopassNotice } from "@t3tools/client-runtime/repopass/controller";
import { repopassNoticeText } from "@t3tools/client-runtime/repopass/copy";
import {
  projectRowsOf,
  type RepopassRecord,
  suggestMachine,
  visibleText,
} from "@t3tools/client-runtime/repopass/model";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { repopass } from "../../state/repopass.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import {
  ActionRow,
  ChoiceRow,
  FieldRow,
  Note,
  SettingsPage,
  StatusRow,
  ToggleRow,
} from "../settings/controls.tsx";
import { RepopassCard } from "./RepopassCard.tsx";

function ConnectForm(props: {
  readonly problem: RepopassNotice | null;
  readonly address: string;
  readonly onConnected: () => void;
}) {
  const m = useMessages();
  const [address, setAddress] = useState(props.address);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RepopassNotice | null>(props.problem);
  const connect = async () => {
    setBusy(true);
    const notice = await repopass.connect(address, token);
    setBusy(false);
    setFailure(notice);
    if (notice === null) props.onConnected();
  };
  return (
    <>
      <GroupedSection
        separated
        problem={failure === null ? undefined : m(repopassNoticeText(failure))}
        footer={m(
          msg`Answer the questions of agents here. Make an owner token on the settings page of ${{ name: "repopass" }}. This app keeps it in the secure storage of this device, and no environment ever gets it.`,
        )}
      >
        <FieldRow
          label={m(msg("Address"))}
          placeholder="https://repopass.example.com"
          defaultValue={props.address}
          verbatim
          disabled={busy}
          onChange={setAddress}
        />
        <FieldRow
          label={m(msg("Owner token"))}
          defaultValue=""
          secret
          disabled={busy}
          onChange={setToken}
        />
      </GroupedSection>
      <Button
        label={m(msg("Connect"))}
        tone="primary"
        fullWidth
        disabled={busy || !address || !token}
        onPress={() => void connect()}
      />
    </>
  );
}

function ProjectList(props: {
  readonly environmentId: EnvironmentId;
  readonly environment: RepopassRecord[string];
}) {
  const m = useMessages();
  const { environmentId } = props;
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) => project.environmentId === environmentId,
  );
  const rows = projectRowsOf(props.environment, projects);
  const [changed, setChanged] = useState<Readonly<Record<string, boolean>>>({});
  const allowed = (row: (typeof rows)[number]) => changed[row.projectId] ?? row.allowed;
  const pending = rows.some((row) => !row.confirmed || allowed(row) !== row.allowed);
  if (rows.length === 0) {
    return <Note>{m(msg("No project here has a repository on GitHub."))}</Note>;
  }
  return (
    <>
      <GroupedSection
        footer={m(
          msg(
            "When you write in a thread of a project that is on here, its agents can read and change this repository without a question. Check that each name is right.",
          ),
        )}
      >
        {rows.map((row) => (
          <ToggleRow
            key={row.projectId}
            title={row.repo}
            description={
              row.previous === null
                ? visibleText(row.title)
                : `${visibleText(row.title)} · ${m(msg`was ${{ previous: visibleText(row.previous) }}`)}`
            }
            value={allowed(row)}
            onChange={(next) => setChanged({ ...changed, [row.projectId]: next })}
          />
        ))}
      </GroupedSection>
      {pending ? (
        <Button
          label={m(msg("Confirm this list"))}
          tone="primary"
          fullWidth
          onPress={() => {
            // The names that this list shows, also if the server sends others right now.
            void repopass.confirmProjects(
              environmentId,
              Object.fromEntries(
                rows.map((row) => [row.projectId, { repo: row.repo, allowed: allowed(row) }]),
              ),
            );
            setChanged({});
          }}
        />
      ) : null}
    </>
  );
}

function EnvironmentSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const m = useMessages();
  const { environmentId, label } = props;
  const state = useAtomValue(repopass.stateAtom);
  const environment = state.record[environmentId];
  const suggested = environment === undefined ? suggestMachine(state.machines, label) : null;
  return (
    <View layout={{ gap: 10 }}>
      <GroupedSection
        title={label}
        footer={
          suggested === null
            ? m(msg("Which machine of your list is this environment?"))
            : m(msg`This looks like the machine ${{ machine: visibleText(suggested.name) }}.`)
        }
      >
        {state.machines.map((machine) => (
          <ChoiceRow
            key={machine.id}
            title={visibleText(machine.name)}
            selected={machine.id === environment?.machineId}
            onPress={() => void repopass.setMachine(environmentId, machine.id)}
          />
        ))}
        <ChoiceRow
          title={m(msg("None"))}
          selected={environment === undefined}
          onPress={() => void repopass.setMachine(environmentId, null)}
        />
      </GroupedSection>
      {environment === undefined ? null : (
        <ProjectList environmentId={environmentId} environment={environment} />
      )}
    </View>
  );
}

/** Connects this device to repopass, and lists every question that waits. */
export function RepopassScreen() {
  const m = useMessages();
  const state = useAtomValue(repopass.stateAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [replacing, setReplacing] = useState(false);
  if (state.status !== "on" || state.link === "unauthorized" || replacing) {
    return (
      <SettingsPage key="connect">
        <ConnectForm
          key={state.link}
          problem={state.link === "unauthorized" ? { kind: "unauthorized" } : null}
          address={state.address ?? ""}
          onConnected={() => setReplacing(false)}
        />
      </SettingsPage>
    );
  }
  return (
    <SettingsPage key="connected">
      {state.requests.map((request) => (
        <RepopassCard key={request.id} request={request} />
      ))}
      {[...presentations].map(([environmentId, presentation]) => (
        <EnvironmentSection
          key={environmentId}
          environmentId={environmentId}
          label={presentation.entry.target.label}
        />
      ))}
      <GroupedSection title={m(msg("Connection"))}>
        <StatusRow
          title={state.address ?? ""}
          line={
            state.link === "live"
              ? m(msg("connected"))
              : state.link === "connecting"
                ? m(msg("connecting"))
                : m(msg("can't be reached, trying again"))
          }
        />
        <ActionRow icon="key" title={m(msg("New token"))} onPress={() => setReplacing(true)} />
        <ActionRow
          icon="xmark.circle"
          title={m(msg("Disconnect"))}
          destructive
          onPress={() => void repopass.disconnect()}
        />
      </GroupedSection>
    </SettingsPage>
  );
}
