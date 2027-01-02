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
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { repopass } from "~/state/repopass";
import { SecretInput } from "../settings/SecretInput";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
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
  const addressId = useId();
  const tokenId = useId();
  const [address, setAddress] = useState(known);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RepopassNotice | null>(problem);
  return (
    <form
      className="flex flex-col gap-3 px-4 py-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        void repopass.connect(address, token).then((notice) => {
          setBusy(false);
          setFailure(notice);
          if (notice === null) onConnected();
        });
      }}
    >
      <p className="text-muted-foreground">
        <T>
          Answer the questions of agents here. Make an owner token on the settings page of{" "}
          <Var>{"repopass"}</Var>. This app keeps it in the secure storage of this device, and no
          environment ever gets it.
        </T>
      </p>
      <label htmlFor={addressId} className="flex flex-col gap-1">
        <T>Address</T>
        <Input
          id={addressId}
          value={address}
          placeholder={gt`${{ example: "https://repopass.example.com" }}`}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setAddress(event.target.value)}
        />
      </label>
      <label htmlFor={tokenId} className="flex flex-col gap-1">
        <T>Owner token</T>
        <SecretInput
          id={tokenId}
          value={token}
          placeholder={gt`${{ example: "rpo_…" }}`}
          onChange={(event) => setToken(event.target.value)}
        />
      </label>
      {failure === null ? null : (
        <p role="alert" className="text-destructive-foreground">
          {m(repopassNoticeText(failure))}
        </p>
      )}
      <Button type="submit" className="self-start" disabled={busy || !address || !token}>
        <T>Connect</T>
      </Button>
    </form>
  );
}

function ProjectList({
  environmentId,
  environment,
}: {
  readonly environmentId: EnvironmentId;
  readonly environment: RepopassRecord[string];
}) {
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const rows = projectRowsOf(environment, projects);
  const [changed, setChanged] = useState<Readonly<Record<string, boolean>>>({});
  const allowed = (row: (typeof rows)[number]) => changed[row.projectId] ?? row.allowed;
  const pending = rows.some((row) => !row.confirmed || allowed(row) !== row.allowed);
  if (rows.length === 0) {
    return (
      <p className="px-4 pb-3 text-xs text-muted-foreground">
        <T>No project here has a repository on GitHub.</T>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2 px-4 pb-4 text-sm">
      <p className="text-xs text-muted-foreground">
        <T>
          When you write in a thread of a checked project, its agents can read and change this
          repository without a question. Check that each name is right.
        </T>
      </p>
      {rows.map((row) => (
        <label key={row.projectId} className="flex items-start gap-2">
          <Checkbox
            className="mt-0.5"
            checked={allowed(row)}
            onCheckedChange={(next) => setChanged({ ...changed, [row.projectId]: next })}
          />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="font-mono text-xs wrap-anywhere" dir="ltr">
              {row.repo}
            </span>
            <span className="text-xs text-muted-foreground wrap-anywhere">
              {visibleText(row.title)}
              {row.previous === null ? null : (
                <>
                  {" · "}
                  <T>
                    was <Var>{visibleText(row.previous)}</Var>
                  </T>
                </>
              )}
            </span>
          </span>
        </label>
      ))}
      {pending ? (
        <Button
          size="sm"
          className="self-start"
          onClick={() => {
            // The names that this list shows, also if the server sends others right now.
            void repopass.confirmProjects(
              environmentId,
              Object.fromEntries(
                rows.map((row) => [row.projectId, { repo: row.repo, allowed: allowed(row) }]),
              ),
            );
            setChanged({});
          }}
        >
          <T>Confirm this list</T>
        </Button>
      ) : null}
    </div>
  );
}

/** Connects this device to repopass, and lists every question that waits. */
export function RepopassSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const state = useAtomValue(repopass.stateAtom);
  const { environments } = useEnvironments();
  const [replacing, setReplacing] = useState(false);
  const connected = state.status === "on" && state.link !== "unauthorized";
  return (
    <SettingsSection id={searchableSetting("repopass").id} title={gt`${{ name: "repopass" }}`}>
      {connected && !replacing ? (
        <>
          <SettingsRow
            title={gt`Connection`}
            description={
              <>
                <span dir="ltr">{state.address}</span>
                {" · "}
                {state.link === "live" ? (
                  <T>connected</T>
                ) : state.link === "connecting" ? (
                  <T>connecting</T>
                ) : (
                  <T>can't be reached, trying again</T>
                )}
              </>
            }
            control={
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setReplacing(true)}>
                  <T>New token</T>
                </Button>
                <Button size="sm" variant="outline" onClick={() => void repopass.disconnect()}>
                  <T>Disconnect</T>
                </Button>
              </div>
            }
          />
          {state.requests.length > 0 ? (
            <div className="flex flex-col gap-2 px-4 py-3">
              <h3 className="text-sm font-medium">
                <T>Waiting for you</T>
              </h3>
              {state.requests.map((request) => (
                <RepopassCard key={request.id} request={request} />
              ))}
            </div>
          ) : null}
          {environments.map(({ environmentId, label }) => {
            const environment = state.record[environmentId];
            const suggested = suggestMachine(state.machines, label);
            return (
              <div key={environmentId}>
                <SettingsRow
                  title={label}
                  description={
                    environment === undefined && suggested !== null ? (
                      <T>
                        This looks like the machine <Var>{visibleText(suggested.name)}</Var>.
                      </T>
                    ) : (
                      <T>Which machine of your list is this environment?</T>
                    )
                  }
                  control={
                    <div className="flex items-center gap-2">
                      {environment === undefined && suggested !== null ? (
                        <Button
                          size="sm"
                          onClick={() => void repopass.setMachine(environmentId, suggested.id)}
                        >
                          <T>Yes, it is</T>
                        </Button>
                      ) : null}
                      <Select
                        value={environment?.machineId ?? NO_MACHINE}
                        onValueChange={(next) =>
                          void repopass.setMachine(
                            environmentId,
                            next === null || next === NO_MACHINE ? null : next,
                          )
                        }
                      >
                        <SelectTrigger
                          size="sm"
                          className="w-40"
                          aria-label={gt`Machine of ${{ environment: label }}`}
                        >
                          <SelectValue>
                            {state.machines.find(({ id }) => id === environment?.machineId)?.name ??
                              gt`None`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value={NO_MACHINE}>
                            <T>None</T>
                          </SelectItem>
                          {state.machines.map((machine) => (
                            <SelectItem key={machine.id} value={machine.id}>
                              {visibleText(machine.name)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  }
                />
                {environment === undefined ? null : (
                  <ProjectList environmentId={environmentId} environment={environment} />
                )}
              </div>
            );
          })}
        </>
      ) : (
        <ConnectForm
          problem={state.link === "unauthorized" ? { kind: "unauthorized" } : null}
          address={state.address ?? ""}
          onConnected={() => setReplacing(false)}
        />
      )}
    </SettingsSection>
  );
}
