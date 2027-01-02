import { useAtomValue } from "@effect/atom-react";
import type { RepopassNotice } from "@t3tools/client-runtime/repopass/controller";
import { repopassAnswerLabel, repopassNoticeText } from "@t3tools/client-runtime/repopass/copy";
import {
  answersOf,
  environmentsOfMachine,
  isDangerous,
  isQuestionOfThread,
  type RepopassAnswerChoice,
  type RepopassRequest,
  visibleCall,
  visibleText,
} from "@t3tools/client-runtime/repopass/model";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { repopass } from "../../state/repopass.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Eyebrow, RequestError, RequestNote } from "../thread/RequestCards.tsx";

/** The agent that asks: its thread if this app knows it, or else the name that it gave. */
function useAsker(request: RepopassRequest): string {
  const m = useMessages();
  const state = useAtomValue(repopass.stateAtom);
  const thread = useAtomValue(
    environmentThreadShells.threadShellAtom({
      environmentId: EnvironmentId.make(environmentsOfMachine(state, request.machine)[0] ?? "none"),
      threadId: ThreadId.make(request.holder || "none"),
    }),
  );
  const machine = visibleText(request.machine);
  return thread === null
    ? m(
        msg`An agent of ${{ name: visibleText(request.label || request.holder) }} asks on ${{ machine }}`,
      )
    : m(msg`${{ thread: thread.title }} asks on ${{ machine }}`);
}

function Box(props: { readonly text: string; readonly maxHeight: number }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 8,
        paddingBottom: 8,
        borderWidth: 1,
      }}
      style={{ background: theme.card, cornerRadius: 12, borderColor: theme.border }}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{ flex: undefined, maxHeight: props.maxHeight }}
      >
        <ScrollViewContent>
          <Text fontSize={14} lineHeight={20} color={theme.foreground} numberOfLines={0}>
            {props.text}
          </Text>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

/** One question of repopass. Everything in it that an agent wrote is plain text. */
export function RepopassCard({ request }: { readonly request: RepopassRequest }) {
  const theme = useTheme();
  const m = useMessages();
  const { link } = useAtomValue(repopass.stateAtom);
  const asker = useAsker(request);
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
  const problem = failure ?? (link === "live" ? null : ({ kind: "unreachable" } as const));
  return (
    <View
      layout={{ gap: 10, padding: 16, borderWidth: 1 }}
      style={{
        background: theme.cardAlt,
        cornerRadius: 20,
        borderColor: dangerous ? theme.danger : theme.border,
      }}
    >
      {dangerous ? <Eyebrow>{m(msg("Dangerous"))}</Eyebrow> : null}
      <Text
        fontSize={18}
        fontWeight="bold"
        color={dangerous ? theme.danger : theme.foreground}
        numberOfLines={0}
      >
        {visibleText(request.title)}
      </Text>
      <Text fontSize={14} lineHeight={20} color={theme.muted} numberOfLines={0}>
        {request.repo === "" ? asker : `${asker} · ${visibleText(request.repo)}`}
      </Text>
      {request.changes.map((change) => (
        <Text
          key={change}
          fontSize={14}
          lineHeight={20}
          color={theme.foreground}
          numberOfLines={0}
        >{`• ${visibleText(change)}`}</Text>
      ))}
      {request.warnings.map((warning) => (
        <RequestError key={warning} message={visibleText(warning)} />
      ))}
      {request.call ? <Box text={visibleCall(request.call)} maxHeight={190} /> : null}
      {request.reason === "" ? null : (
        <View layout={{ gap: 4 }}>
          <RequestNote>{m(msg("The agent says"))}</RequestNote>
          <Box text={visibleText(request.reason)} maxHeight={130} />
        </View>
      )}
      {request.at_limit === "" ? null : <RequestNote>{visibleText(request.at_limit)}</RequestNote>}
      <View layout={{ gap: 8 }}>
        {dangerous && !reviewing ? (
          <>
            <Button
              label={m(repopassAnswerLabel("deny", request))}
              disabled={disabled}
              onPress={() => void answer("deny")}
              fullWidth
            />
            <Button
              label={m(msg("I read the exact call…"))}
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
              <Button label={m(msg("Back"))} onPress={() => setReviewing(false)} fullWidth />
            ) : null}
          </>
        )}
      </View>
      <RequestError message={problem === null ? null : m(repopassNoticeText(problem))} />
    </View>
  );
}

/** The questions of a thread and, in the root thread, those of its workers. */
export function RepopassThreadCards(props: { readonly threadRef: ScopedThreadRef }) {
  const { requests } = useAtomValue(repopass.stateAtom);
  const mine = requests.filter((request) => isQuestionOfThread(request, props.threadRef));
  if (mine.length === 0) return null;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ maxHeight: 380 }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>
        {mine.map((request) => (
          <RepopassCard key={request.id} request={request} />
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
