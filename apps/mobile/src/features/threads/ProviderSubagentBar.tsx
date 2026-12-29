import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatProviderSubagentStatus,
  type ProviderSubagentStatus,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { NativeChildWorkSheet } from "./NativeChildWorkSheet";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar";
import { useVisibleSecondClock } from "./use-visible-second-clock";

/** Writes to a running subagent. The subagent's thread shows the message once it was read. */
export function SubagentMessageForm(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const send = useAtomCommand(threadEnvironment.messageSubagent, { reportFailure: false });
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const submit = async () => {
    if (sending || !text.trim()) return;
    setSending(true);
    const result = await send({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, text },
    });
    setSending(false);
    if (result._tag === "Success") setText("");
    else if (!isAtomCommandInterrupted(result))
      Dialog.alert(
        gt`Could not send the message`,
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ?? undefined,
      );
  };
  return (
    <View className="flex-row items-center gap-2">
      <TextInput
        className="min-w-0 flex-1"
        accessibilityLabel={gt`Message this subagent`}
        placeholder={gt`Message this subagent`}
        value={text}
        editable={!sending}
        onChangeText={setText}
        onFocus={() => props.onFocusChange(true)}
        onBlur={() => props.onFocusChange(false)}
        onSubmitEditing={() => void submit()}
        returnKeyType="send"
      />
      <Button
        label={gt`Send`}
        tone="primary"
        loading={sending}
        disabled={!text.trim()}
        onPress={() => void submit()}
      />
    </View>
  );
}

export function ProviderSubagentBar(props: {
  readonly provider: Pick<ServerProvider, "driver" | "icon" | "iconUrl"> | null;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  readonly status: ProviderSubagentStatus | null;
  readonly onOpenParent: (() => void) | null;
  /** Set for providers whose children T3 reads on demand instead of streaming. */
  readonly inspect: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null;
  /** The field for a message, while the subagent takes one. */
  readonly message: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [inspecting, setInspecting] = useState(false);
  const { status } = props;
  const live = status !== null && isOrchestrationV2WorkActive(status.status);
  const nowMs = useVisibleSecondClock(live);
  const visibleStatus = formatProviderSubagentStatus(status, nowMs, messages);
  const statusLabel = live
    ? formatProviderSubagentStatus({ ...status, startedAt: null }, 0, messages)
    : visibleStatus;
  const modelDescription =
    props.effortLabel === null ? props.modelLabel : `${props.modelLabel}, ${props.effortLabel}`;

  const bar = (
    <ReadOnlyComposerBar>
      <View
        accessible
        accessibilityLabel={
          props.message
            ? gt`${{ modelDescription }} subagent, ${{ statusLabel }}.`
            : gt`${{ modelDescription }} subagent, ${{ statusLabel }}. It runs on its own and cannot take messages.`
        }
        className="min-w-0 flex-1 gap-0.5"
      >
        <View className="min-w-0 flex-row items-center gap-1.5">
          {props.provider ? (
            <ProviderIcon
              icon={props.provider.icon}
              iconUrl={props.provider.iconUrl}
              provider={props.provider.driver}
              size={16}
            />
          ) : null}
          <Text numberOfLines={1} className="min-w-0 shrink font-t3-bold text-sm text-foreground">
            {props.modelLabel}
          </Text>
          {props.effortLabel === null ? null : (
            <Text
              numberOfLines={1}
              className="shrink-0 font-sans text-sm text-foreground-secondary"
            >
              {props.effortLabel}
            </Text>
          )}
        </View>
        <Text
          numberOfLines={1}
          className="font-sans text-xs text-foreground-secondary"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {visibleStatus}
        </Text>
      </View>
      {props.inspect ? (
        <Button
          label={gt({ context: "noun, opens the subagent's work log" })`Work`}
          tone="secondary"
          onPress={() => setInspecting(true)}
        />
      ) : null}
      {props.onOpenParent ? (
        <Button label={gt`Open parent`} tone="secondary" onPress={props.onOpenParent} />
      ) : null}
      {props.inspect && inspecting ? (
        <NativeChildWorkSheet {...props.inspect} onClose={() => setInspecting(false)} />
      ) : null}
    </ReadOnlyComposerBar>
  );
  return (
    <View className="gap-2">
      {props.message}
      {bar}
    </View>
  );
}
