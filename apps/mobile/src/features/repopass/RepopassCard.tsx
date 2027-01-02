import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { RepopassNotice } from "@t3tools/client-runtime/repopass/controller";
import { repopassAnswerLabel, repopassNoticeText } from "@t3tools/client-runtime/repopass/copy";
import {
  answersOf,
  environmentsOfMachine,
  isDangerous,
  type RepopassAnswerChoice,
  type RepopassRequest,
  visibleCall,
  visibleText,
} from "@t3tools/client-runtime/repopass/model";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { useThreadShell } from "../../state/entities";
import { repopass } from "../../state/repopass";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";

/** The agent that asks: its thread if this app knows it, or else the name that it gave. */
function Asker({ request }: { readonly request: RepopassRequest }) {
  const state = useAtomValue(repopass.stateAtom);
  const openThread = useOpenLinkedThread();
  const environmentId = environmentsOfMachine(state, request.machine)[0];
  const ref =
    environmentId === undefined || request.holder === ""
      ? null
      : scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(request.holder));
  const thread = useThreadShell(ref);
  return ref !== null && thread !== null ? (
    <AppText
      accessibilityRole="link"
      className="font-t3-medium text-sm text-foreground"
      onPress={() => openThread(ref)}
    >
      {thread.title}
    </AppText>
  ) : (
    <T>
      An agent of <Var>{visibleText(request.label || request.holder)}</Var>
    </T>
  );
}

/** One question of repopass. Everything in it that an agent wrote is plain text. */
export function RepopassCard({ request }: { readonly request: RepopassRequest }) {
  const gt = useGT();
  const m = useMessages();
  const { link } = useAtomValue(repopass.stateAtom);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RepopassNotice | null>(null);
  const dangerous = isDangerous(request);
  const answer = async (choice: RepopassAnswerChoice) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    setFailure(await repopass.answer(request, choice));
    setBusy(false);
  };
  const disabled = busy || link !== "live";
  return (
    <View
      className={cn(
        "gap-2.5 rounded-[20px] border bg-card-alt p-4",
        dangerous ? "border-danger-foreground" : "border-border",
      )}
    >
      {dangerous ? (
        <AppText className="font-t3-bold text-2xs tracking-[1.1px] text-danger-foreground">
          {gt`Dangerous`.toUpperCase()}
        </AppText>
      ) : null}
      <AppText className="font-t3-bold text-lg text-foreground">
        {visibleText(request.title)}
      </AppText>
      <AppText className="text-sm text-foreground-muted">
        <T>
          <Var>
            <Asker request={request} />
          </Var>{" "}
          asks on <Var>{visibleText(request.machine)}</Var>
        </T>
        {request.repo === "" ? null : ` · ${visibleText(request.repo)}`}
      </AppText>
      {request.changes.map((change) => (
        <AppText key={change} className="text-sm text-foreground">
          {`• ${visibleText(change)}`}
        </AppText>
      ))}
      {request.warnings.map((warning) => (
        <AppText key={warning} className="text-sm text-danger-foreground">
          {visibleText(warning)}
        </AppText>
      ))}
      {request.call ? (
        <ScrollView
          className="max-h-48 grow-0 rounded-xl border border-border bg-card px-3 py-2"
          nestedScrollEnabled
        >
          <AppText selectable className="font-mono text-sm text-foreground">
            {visibleCall(request.call)}
          </AppText>
        </ScrollView>
      ) : null}
      {request.reason === "" ? null : (
        <View className="gap-0.5 rounded-xl border border-dashed border-border px-3 py-2">
          <AppText className="text-xs text-foreground-muted">
            <T>The agent says</T>
          </AppText>
          <ScrollView className="max-h-32 grow-0" nestedScrollEnabled>
            <AppText className="text-sm text-foreground-secondary">
              {visibleText(request.reason)}
            </AppText>
          </ScrollView>
        </View>
      )}
      {request.at_limit === "" ? null : (
        <AppText className="text-xs text-foreground-muted">{visibleText(request.at_limit)}</AppText>
      )}
      <View className="gap-2">
        {dangerous && !reviewing ? (
          <>
            <Button
              label={m(repopassAnswerLabel("deny", request))}
              disabled={disabled}
              onPress={() => void answer("deny")}
              fullWidth
            />
            <Button
              label={gt`I read the exact call…`}
              onPress={() => setReviewing(true)}
              fullWidth
            />
          </>
        ) : (
          <>
            {answersOf(request)
              .filter((choice) => !dangerous || choice !== "deny")
              .map((choice) => (
                <Button
                  key={choice}
                  label={m(repopassAnswerLabel(choice, request))}
                  tone={choice !== "once" ? "secondary" : dangerous ? "danger" : "primary"}
                  disabled={disabled}
                  onPress={() => void answer(choice)}
                  fullWidth
                />
              ))}
            {/* Where the button of the step before was, so a double tap can't approve. */}
            {dangerous ? (
              <Button label={gt`Back`} onPress={() => setReviewing(false)} fullWidth />
            ) : null}
          </>
        )}
      </View>
      {failure !== null || link !== "live" ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="text-sm text-danger-foreground"
        >
          {m(repopassNoticeText(failure ?? { kind: "unreachable" }))}
        </AppText>
      ) : null}
    </View>
  );
}
