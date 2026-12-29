import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatProviderSubagentStatus,
  type ProviderSubagentStatus,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { type ReactNode, useState } from "react";
import { MaskedView, Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar.tsx";
import { RequestField } from "./RequestCards.tsx";

/** Writes to a running subagent. The subagent's thread shows the message once it was read. */
export function SubagentMessageForm(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  // The field keeps its own text, so a new one takes its place after a send.
  const [sent, setSent] = useState(0);
  const submit = async () => {
    if (sending || !text.trim()) return;
    setSending(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.messageSubagent,
      {
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId, text },
      },
      { reportFailure: false },
    );
    setSending(false);
    if (result._tag === "Success") {
      setText("");
      setSent((count) => count + 1);
    } else if (!isAtomCommandInterrupted(result)) {
      void showAlert(
        mNow(msg("Could not send the message")),
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ?? "",
      );
    }
  };
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View layout={{ flex: 1, minWidth: 0 }}>
        <RequestField
          key={sent}
          placeholder={m(msg("Message this subagent"))}
          editable={!sending}
          onChange={setText}
        />
      </View>
      <Button
        label={m(msg("Send"))}
        tone="primary"
        disabled={sending || !text.trim()}
        onPress={() => void submit()}
      />
    </View>
  );
}

/**
 * apps/mobile's ProviderSubagentBar: stands in for the composer on provider-native subagent
 * threads, showing model/status, an optional "Work" inspector sheet, and "Open parent".
 */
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
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { status } = props;
  const live = status !== null && isOrchestrationV2WorkActive(status.status);
  const nowMs = useSecondClock(live);
  const visibleStatus = formatProviderSubagentStatus(status, nowMs, m);
  const statusLabel = live
    ? formatProviderSubagentStatus({ ...status, startedAt: null }, 0, m)
    : visibleStatus;

  const bar = (
    <ReadOnlyComposerBar>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          {props.provider ? (
            <ProviderIcon
              driver={props.provider.driver}
              icon={props.provider.icon}
              iconUrl={props.provider.iconUrl}
              size={16}
            />
          ) : null}
          <Text
            fontSize={14}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1, minWidth: 0 }}
          >
            {props.modelLabel}
          </Text>
          {props.effortLabel === null ? null : (
            <Text fontSize={14} color={theme.secondary} numberOfLines={1} iosRenderer="label">
              {props.effortLabel}
            </Text>
          )}
        </View>
        {/* Nitro Text has no accessibilityLabel. The mask keeps the clock outside VoiceOver's tree. */}
        <MaskedView
          maskElement={
            <Text fontSize={12} numberOfLines={1} iosRenderer="label">
              {visibleStatus}
            </Text>
          }
        >
          <Text
            fontSize={12}
            numberOfLines={1}
            iosRenderer="label"
            color="#00000000"
            style={{ background: theme.secondary }}
          >
            {props.message
              ? statusLabel
              : m(msg`${{ statusLabel }}. It runs on its own and cannot take messages.`)}
          </Text>
        </MaskedView>
      </View>
      {props.inspect ? (
        <Button
          label={m(msg({ context: "noun, opens the subagent's work log" })`Work`)}
          tone="secondary"
          compact
          onPress={() => navigation.push("NativeChildWork", props.inspect!)}
        />
      ) : null}
      {props.onOpenParent ? (
        <Button
          label={m(msg("Open parent"))}
          tone="secondary"
          compact
          onPress={props.onOpenParent}
        />
      ) : null}
    </ReadOnlyComposerBar>
  );
  return (
    <View layout={{ gap: 8 }}>
      {props.message}
      {bar}
    </View>
  );
}
