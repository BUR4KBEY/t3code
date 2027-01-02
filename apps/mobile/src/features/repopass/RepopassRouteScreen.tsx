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
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { repopass } from "../../state/repopass";
import { ConnectionFormField } from "../connection/ConnectionFormField";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSelectRow } from "../settings/components/SettingsSelectRow";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { RepopassCard } from "./RepopassCard";

const NO_MACHINE = "none";

function ConnectForm({
  problem,
  address: known,
  onConnected,
}: {
  readonly problem: RepopassNotice | null;
  readonly address: string;
  readonly onConnected: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [address, setAddress] = useState(known);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RepopassNotice | null>(problem);
  const connect = async () => {
    if (busy || !address || !token) return;
    setBusy(true);
    const notice = await repopass.connect(address, token);
    setBusy(false);
    setFailure(notice);
    if (notice === null) onConnected();
  };
  return (
    <View className="gap-3">
      <AppText textRole="footnote" className="px-4 text-foreground-muted">
        <T>
          Answer the questions of agents here. Make an owner token on the settings page of{" "}
          <Var>{"repopass"}</Var>. This app keeps it in the secure storage of this device, and no
          environment ever gets it.
        </T>
      </AppText>
      <ConnectionFormField
        label={gt`Address`}
        value={address}
        placeholder={gt`${{ example: "https://repopass.example.com" }}`}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        onChangeText={setAddress}
      />
      <SecretTextInput
        accessibilityLabel={gt`Owner token`}
        placeholder={gt`Owner token`}
        value={token}
        editable={!busy}
        onChangeText={setToken}
        onSubmitEditing={() => void connect()}
      />
      {failure === null ? null : (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="px-4 text-sm text-danger-foreground"
        >
          {m(repopassNoticeText(failure))}
        </AppText>
      )}
      <Button
        label={gt`Connect`}
        tone="primary"
        loading={busy}
        disabled={!address || !token}
        onPress={() => void connect()}
        fullWidth
      />
    </View>
  );
}

function ProjectList({
  environmentId,
  environment,
}: {
  readonly environmentId: EnvironmentId;
  readonly environment: RepopassRecord[string];
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const rows = projectRowsOf(environment, projects);
  const [changed, setChanged] = useState<Readonly<Record<string, boolean>>>({});
  const allowed = (row: (typeof rows)[number]) => changed[row.projectId] ?? row.allowed;
  const pending = rows.some((row) => !row.confirmed || allowed(row) !== row.allowed);
  if (rows.length === 0) {
    return (
      <AppText textRole="footnote" className="px-4 pb-3 text-foreground-muted">
        <T>No project here has a repository on GitHub.</T>
      </AppText>
    );
  }
  return (
    <>
      <AppText textRole="footnote" className="px-4 pb-1 text-foreground-muted">
        <T>
          When you write in a thread of a project that is on here, its agents can read and change
          this repository without a question. Check that each name is right.
        </T>
      </AppText>
      {rows.map((row) => (
        <SettingsSwitchRow
          key={row.projectId}
          label={row.repo}
          subtitle={
            row.previous === null
              ? visibleText(row.title)
              : `${visibleText(row.title)} · ${gt`was ${{ previous: visibleText(row.previous) }}`}`
          }
          value={allowed(row)}
          onValueChange={(next) => setChanged({ ...changed, [row.projectId]: next })}
        />
      ))}
      {pending ? (
        <View className="px-4 pb-4 pt-1">
          <Button
            label={gt`Confirm this list`}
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
        </View>
      ) : null}
    </>
  );
}

/** Connects this device to repopass, and lists every question that waits. */
export function RepopassRouteScreen() {
  const gt = useGT();
  const state = useAtomValue(repopass.stateAtom);
  const { environments } = useEnvironments();
  const insets = useSafeAreaInsets();
  const [replacing, setReplacing] = useState(false);
  const connected = state.status === "on" && state.link !== "unauthorized";
  return (
    <SettingsScreen title="repopass">
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {connected && !replacing ? (
          <>
            {state.requests.length > 0 ? (
              <View className="gap-3">
                <AppText textRole="footnote" className="px-4 font-t3-medium text-foreground-muted">
                  <T>Waiting for you</T>
                </AppText>
                {state.requests.map((request) => (
                  <RepopassCard key={request.id} request={request} />
                ))}
              </View>
            ) : null}
            {environments.map(({ environmentId, label }) => {
              const environment = state.record[environmentId];
              const suggested =
                environment === undefined ? suggestMachine(state.machines, label) : null;
              const machine = state.machines.find(({ id }) => id === environment?.machineId);
              return (
                <ListSection key={environmentId} title={label}>
                  <SettingsSelectRow
                    label={gt`Machine in your list`}
                    value={machine === undefined ? gt`None` : visibleText(machine.name)}
                    actions={[{ id: NO_MACHINE, name: gt`None` }, ...state.machines].map(
                      ({ id, name }) => ({
                        id,
                        title: visibleText(name),
                        state: id === (machine?.id ?? NO_MACHINE) ? "on" : "off",
                      }),
                    )}
                    onSelect={(id) =>
                      void repopass.setMachine(environmentId, id === NO_MACHINE ? null : id)
                    }
                  />
                  {suggested === null ? null : (
                    <View className="gap-2 px-4 pb-4">
                      <AppText textRole="footnote" className="text-foreground-muted">
                        <T>
                          This looks like the machine <Var>{visibleText(suggested.name)}</Var>.
                        </T>
                      </AppText>
                      <Button
                        label={gt`Yes, it is`}
                        size="compact"
                        tone="primary"
                        onPress={() => void repopass.setMachine(environmentId, suggested.id)}
                      />
                    </View>
                  )}
                  {environment === undefined ? null : (
                    <ProjectList environmentId={environmentId} environment={environment} />
                  )}
                </ListSection>
              );
            })}
            <ListSection title={gt`Connection`}>
              <View className="gap-3 p-4">
                <AppText className="text-sm text-foreground-muted">
                  {state.address}
                  {" · "}
                  {state.link === "live" ? (
                    <T>connected</T>
                  ) : state.link === "connecting" ? (
                    <T>connecting</T>
                  ) : (
                    <T>can't be reached, trying again</T>
                  )}
                </AppText>
                <View className="flex-row flex-wrap gap-2">
                  <Button label={gt`New token`} size="compact" onPress={() => setReplacing(true)} />
                  <Button
                    label={gt`Disconnect`}
                    size="compact"
                    onPress={() => void repopass.disconnect()}
                  />
                </View>
              </View>
            </ListSection>
          </>
        ) : (
          <ConnectForm
            key={state.link === "unauthorized" ? "again" : "first"}
            problem={state.link === "unauthorized" ? { kind: "unauthorized" } : null}
            address={state.address ?? ""}
            onConnected={() => setReplacing(false)}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
