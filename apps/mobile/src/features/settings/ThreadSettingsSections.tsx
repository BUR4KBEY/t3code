import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef, type ComponentProps } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DEFAULT_SERVER_SETTINGS, PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import {
  toggleAllByDefaultFilter,
  USAGE_PAUSE_SCRIPT_EXAMPLE,
  usageThresholdPauseChoices,
} from "@t3tools/shared/usageLimits";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { NumberField } from "../../components/ui/NumberField";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.boringSidebarEnabled === true;

  // Preference load errors resolve to empty preferences, so this only waits out the first read.
  if (!AsyncResult.isSuccess(preferences))
    return <SettingsScreen title={gt`Labs`}>{null}</SettingsScreen>;
  if (preferences.value.labsWarningAccepted !== true) {
    return (
      <SettingsScreen title={gt`Labs`}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1"
          contentContainerClassName="gap-9 px-8 pt-8 pb-6"
        >
          <View className="items-center gap-5">
            <SymbolView name="flask" size={44} tintColorClassName="accent-warning-foreground" />
            <Text className="text-center text-2xl font-t3-bold text-foreground">
              {gt`Labs features are not stable`}
            </Text>
          </View>
          <View className="gap-6">
            <LabsWarningPoint
              icon="hammer"
              title={gt`Still being built`}
              body={gt`Features here can change or go away in any update.`}
            />
            <LabsWarningPoint
              icon="exclamationmark.triangle"
              title={gt`Things can break`}
              body={gt`Some act on your threads and machines, so expect rough edges.`}
            />
            <LabsWarningPoint
              icon="slider.horizontal.3"
              title={gt`You stay in control`}
              body={gt`Turn on only what you want to try. You can turn any of them off here later.`}
            />
          </View>
        </ScrollView>
        <View className="px-6 pt-3" style={{ paddingBottom: Math.max(insets.bottom, 18) + 6 }}>
          <Button
            tone="primary"
            fullWidth
            label={gt`I understand`}
            onPress={() => {
              void savePreferences({ labsWarningAccepted: true });
            }}
          />
        </View>
      </SettingsScreen>
    );
  }

  return (
    <SettingsScreen title={gt`Labs`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View className="gap-3">
          <SettingsSection title={gt`Sidebar`}>
            <SettingsSwitchRow
              icon="folder"
              label={gt`Boring sidebar (group by project)`}
              value={boringSidebarEnabled}
              onValueChange={(value) => {
                void savePreferences({ boringSidebarEnabled: value });
              }}
            />
            <SettingsSwitchRow
              icon="paintbrush"
              label={gt`Group color background`}
              value={preferences.value.sidebarThreadGroupTint === true}
              onValueChange={(value) => void savePreferences({ sidebarThreadGroupTint: value })}
            />
          </SettingsSection>
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.`}
          </Text>
        </View>
        <MachineBetaSection
          title={gt`Thread groups`}
          icon="square.grid.2x2"
          capability="threadGroups"
          setting="threadGroupsEnabled"
          description={
            Platform.OS === "ios"
              ? gt`Long-press a thread. Choose More → Add to group, or More → Group if already grouped. Forks and agent-started threads join automatically. Subagents stay separate.`
              : gt`Long-press a thread. Under More (then Organize if shown), choose Add to group or Move to group. Forks and agent-started threads join automatically. Subagents stay separate.`
          }
        />
        <MachineBetaSection
          title={gt`Fast worktree checkout`}
          icon="bolt.circle"
          capability="fastWorktreeCheckout"
          setting="fastWorktreeCheckout"
          description={gt`On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
        />
        <MachineBetaSection
          title={gt`Background compaction`}
          icon="arrow.down.right.and.arrow.up.left"
          setting="backgroundCompactionEnabled"
          description={m(backgroundCompactionDescription)}
        />
        <MachineBetaSection
          title={gt`MCP gateway`}
          icon="server.rack"
          setting="mcpGatewayEnabled"
          description={gt`T3 Code handles HTTP MCP sign-in. Sign in again here if you signed in elsewhere. Once T3 Code knows the tools, Claude starts command servers on first use. To start a server every session, use Settings → Tools. Changes apply when the agent restarts.`}
        />
      </ScrollView>
    </SettingsScreen>
  );
}

function LabsWarningPoint(props: {
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly title: string;
  readonly body: string;
}) {
  return (
    <View className="flex-row gap-4">
      <SymbolView name={props.icon} size={26} tintColorClassName="accent-primary-text" />
      <View className="flex-1 gap-0.5">
        <Text className="text-base font-t3-medium text-foreground">{props.title}</Text>
        <Text className="text-base text-foreground-muted">{props.body}</Text>
      </View>
    </View>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

const USAGE_WINDOW_KINDS = [
  { kind: "session", label: msg("Session windows") },
  { kind: "weekly", label: msg("Weekly windows") },
  { kind: "monthly", label: msg("Monthly windows") },
  { kind: "other", label: msg("Other windows") },
] as const;

const USAGE_PAUSE_AGGREGATIONS = [
  {
    value: "pooled",
    label: msg("Pooled across accounts"),
    description: msg("Combine each provider's accounts into one remaining amount."),
  },
  {
    value: "perAccount",
    label: msg("Each account"),
    description: msg("Pause when any one account reaches the threshold."),
  },
] as const;

const USAGE_PAUSE_MODES = [
  {
    value: "rules",
    label: msg("Use settings"),
    description: msg("Pause at the remaining amount, windows, and accounts set here."),
  },
  {
    value: "script",
    label: msg("Use a script"),
    description: msg(
      "Your JavaScript sees every usage window and running agent and picks which to stop.",
    ),
  },
] as const;

function UsagePauseScriptField(props: {
  readonly script: string;
  readonly disabled: boolean;
  readonly onSave: (script: string) => void;
}) {
  const gt = useGT();
  const draft = useRef<string | null>(null);
  const save = () => {
    const text = draft.current;
    draft.current = null;
    if (text !== null && text !== props.script) props.onSave(text);
  };
  // Android Back hides the keyboard without ending editing, so leaving the screen saves too.
  const saveOnExit = useEffectEvent(save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent script draft to server settings when the field unmounts
  useEffect(() => () => saveOnExit(), []);
  return (
    <View className="gap-2 px-4 py-3">
      <Text className="text-sm text-foreground-muted">
        <T>
          JavaScript function body, run on the server. Errors are written to the server log and stop
          nothing.
        </T>
      </Text>
      <AppTextInput
        key={props.script}
        accessibilityLabel={gt`Usage pause script`}
        defaultValue={props.script}
        onChangeText={(text) => {
          draft.current = text;
        }}
        editable={!props.disabled}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        className="min-h-60 rounded-xl px-3 py-2 font-mono text-sm text-foreground"
        onEndEditing={save}
      />
    </View>
  );
}

/**
 * Usage-limit and auto-settle rows. The Threads page owns their writes, so they share its queue
 * with the page's other project overrides, and their project override reset.
 */
export function AutoSettleSettingsRows(props: {
  readonly write: (patch: ServerSettingsPatch) => void;
  readonly pending: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);

  const projectMembers = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const displayTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    resolveMobileSettingsTargets(selectedTargets, projectMembers).every((target) =>
      writableEnvironments.has(target.environment.environmentId),
    );
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      autoContinueAfterOutage?: boolean;
      snoozeLimitedThreads?: boolean;
    },
  ) => props.write(patch);

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    {
      environmentId: reference.environment.environmentId,
      projectId: reference.projectId,
      settings: referenceSettings,
    },
    displayTargets.map((target) => ({
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      label: target.environment.label,
      settings: target.settings,
    })),
  );

  const disabled = !canWriteSettings || props.pending;
  const disabledFor = (...keys: string[]) =>
    disabled || managedSettingReason(displayTargets, keys, m) !== undefined;
  const afterDays = referenceSettings.sidebarAutoSettleAfterDays;
  const pause = referenceSettings.usageThresholdPause;
  const pauseEnabled = displayTargets.every(
    (target) => target.settings.usageThresholdPause.enabled === pause.enabled,
  )
    ? pause.enabled
    : null;
  const pauseDisabled = disabledFor("usageThresholdPause");
  const writePause = (patch: NonNullable<ServerSettingsPatch["usageThresholdPause"]>) =>
    props.write({ usageThresholdPause: patch });
  const pauseChoices = usageThresholdPauseChoices(
    displayTargets.flatMap(
      (target) => presentations.get(target.environment.environmentId)?.serverConfig ?? [],
    ),
  );
  const pauseFilters = [
    {
      title: gt`Watched providers`,
      selected: pause.drivers as readonly string[],
      options: pauseChoices.drivers.map((driver) => ({
        value: driver as string,
        label: PROVIDER_DISPLAY_NAMES[driver] ?? String(driver),
      })),
      write: (values: string[]) =>
        writePause({
          drivers: pauseChoices.drivers.filter((driver) => values.includes(driver)),
        }),
    },
    {
      title: gt`Watched accounts`,
      selected: pause.accountIds,
      options: pauseChoices.accounts.map((account) => ({
        value: account.id,
        label: account.label,
      })),
      write: (values: string[]) => writePause({ accountIds: values }),
    },
  ];
  return (
    <View className="gap-6">
      {!projectSelected ? (
        <SettingsSection title={gt`Usage limits`}>
          <SettingsSwitchRow
            icon="clock"
            label={gt`Resume after usage limits`}
            subtitle={gt`Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.`}
            value={uniformMobileSetting(displayTargets, "autoResumeLimitedThreads")}
            disabled={disabledFor("autoResumeLimitedThreads")}
            onValueChange={(value) => writeToAll({ autoResumeLimitedThreads: value })}
          />
          <SettingsSwitchRow
            icon="clock"
            label={gt`Continue after provider outages`}
            subtitle={gt`When omp stops because its provider is down, wait a few minutes and continue. T3 Code tries up to 5 times over about 4 hours. You can cancel in each thread.`}
            value={uniformMobileSetting(displayTargets, "autoContinueAfterOutage")}
            disabled={disabledFor("autoContinueAfterOutage")}
            onValueChange={(value) => writeToAll({ autoContinueAfterOutage: value })}
          />
          <SettingsSwitchRow
            icon="clock"
            label={gt`Snooze until limits reset`}
            subtitle={gt`Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.`}
            value={uniformMobileSetting(displayTargets, "snoozeLimitedThreads")}
            disabled={disabledFor("snoozeLimitedThreads")}
            onValueChange={(value) => writeToAll({ snoozeLimitedThreads: value })}
          />
          <SettingsSwitchRow
            icon="pause"
            label={gt`Pause agents at a usage threshold`}
            subtitle={gt`Stop running agents when a usage limit drops to a set amount remaining, then continue them when it resets. You can cancel the continuation in each thread.`}
            value={pauseEnabled}
            disabled={pauseDisabled}
            onValueChange={(enabled) => writePause({ enabled })}
          />
          {pause.enabled
            ? USAGE_PAUSE_MODES.map((choice) => (
                <ListChoiceRow
                  key={choice.value}
                  label={m(choice.label)}
                  description={m(choice.description)}
                  selected={pause.mode === choice.value}
                  separated
                  disabled={pauseDisabled}
                  onPress={() =>
                    writePause(
                      choice.value === "script" && pause.script.trim() === ""
                        ? { mode: "script", script: USAGE_PAUSE_SCRIPT_EXAMPLE }
                        : { mode: choice.value },
                    )
                  }
                />
              ))
            : null}
          {pause.enabled && pause.mode === "script" ? (
            <UsagePauseScriptField
              script={pause.script}
              disabled={pauseDisabled}
              onSave={(script) => writePause({ script })}
            />
          ) : null}
          {pause.enabled && pause.mode === "rules" ? (
            <View className="flex-row items-center gap-4 px-4 py-4 android:min-h-14 android:py-3">
              <View className="w-[22px] android:w-6" />
              <Text className="flex-1 text-foreground text-lg android:text-base">
                <T>Remaining usage</T>
              </Text>
              <NumberField
                label={gt`Remaining usage`}
                min={1}
                max={99}
                formatValue={(value) => `${value}%`}
                value={pause.remainingPercent}
                disabled={pauseDisabled}
                onValueChange={(remainingPercent) => writePause({ remainingPercent })}
              />
            </View>
          ) : null}
        </SettingsSection>
      ) : null}
      {!projectSelected && pause.enabled && pause.mode === "rules" ? (
        <SettingsSection title={gt`Usage threshold`}>
          {USAGE_WINDOW_KINDS.map(({ kind, label }) => {
            const on = pause.windowKinds.includes(kind);
            return (
              <SettingsSwitchRow
                key={kind}
                label={m(label)}
                value={on}
                // At least one window must stay watched.
                disabled={pauseDisabled || (on && pause.windowKinds.length === 1)}
                onValueChange={(next) =>
                  writePause({
                    windowKinds: USAGE_WINDOW_KINDS.flatMap((entry) =>
                      entry.kind === kind
                        ? next
                          ? [kind]
                          : []
                        : pause.windowKinds.includes(entry.kind)
                          ? [entry.kind]
                          : [],
                    ),
                  })
                }
              />
            );
          })}
          {USAGE_PAUSE_AGGREGATIONS.map((choice) => (
            <ListChoiceRow
              key={choice.value}
              label={m(choice.label)}
              description={m(choice.description)}
              selected={pause.aggregation === choice.value}
              separated
              disabled={pauseDisabled}
              onPress={() => writePause({ aggregation: choice.value })}
            />
          ))}
        </SettingsSection>
      ) : null}
      {!projectSelected && pause.enabled && pause.mode === "rules"
        ? pauseFilters.map((filter) =>
            filter.options.length === 0 ? null : (
              <SettingsSection key={filter.title} title={filter.title}>
                {filter.options.map((option) => (
                  <SettingsSwitchRow
                    key={option.value}
                    label={option.label}
                    value={filter.selected.length === 0 || filter.selected.includes(option.value)}
                    disabled={pauseDisabled}
                    onValueChange={(on) => {
                      const next = toggleAllByDefaultFilter(
                        filter.selected,
                        filter.options.map((entry) => entry.value),
                        option.value,
                        on,
                      );
                      if (next !== null) filter.write(next);
                    }}
                  />
                ))}
              </SettingsSection>
            ),
          )
        : null}
      <SettingsSection title={gt`Auto-settle`}>
        <SettingsSwitchRow
          icon="arrow.triangle.branch"
          label={gt`Auto-settle merged threads`}
          value={referenceSettings.sidebarAutoSettleOnMerge}
          disabled={disabledFor("sidebarAutoSettleOnMerge")}
          onValueChange={(value) => writeToAll({ sidebarAutoSettleOnMerge: value })}
        />
        <SettingsSwitchRow
          icon="clock"
          label={gt`Auto-settle inactive threads`}
          value={afterDays !== null}
          disabled={disabledFor("sidebarAutoSettleAfterDays")}
          onValueChange={(value) =>
            writeToAll({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
          }
        />
        {afterDays !== null ? (
          <View className="flex-row items-center gap-4 px-4 py-4 android:min-h-14 android:py-3">
            <View className="w-[22px] android:w-6" />
            <Text className="flex-1 text-foreground text-lg android:text-base">
              <T>Inactive days</T>
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
      </SettingsSection>
      {!props.pending && mismatches.length > 0 ? (
        <SettingsSection title={gt`Across environments`}>
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">
              <T>Auto-settle defaults differ</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Button
              label={gt`Apply auto-settle defaults`}
              tone="secondary"
              disabled={disabledFor("sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays")}
              onPress={() => writeToAll(autoSettlePatch)}
            />
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

export function WorkingSectionSettings() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;

  return (
    <View className="gap-3">
      <SettingsSection title={gt`Sidebar`}>
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt`Working section`}
          value={workingShelfEnabled}
          onValueChange={(value) => {
            void savePreferences({ workingShelfEnabled: value });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Fold working and monitoring threads into a Working section. They return to the top of the
          list when they need you. While this is on, active threads are ordered by time and cannot
          be moved.
        </T>
      </Text>
    </View>
  );
}

export function NewThreadSettingsSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const useLastProject =
    AsyncResult.isSuccess(preferences) && preferences.value.useLastProjectForNewThreads !== false;

  return (
    <SettingsSection title={gt`New threads`}>
      <SettingsSwitchRow
        icon="square.and.pencil"
        label={gt`Use last project`}
        subtitle={gt`Start new threads in the last project you used on this device.`}
        value={useLastProject}
        onValueChange={(value) => {
          void savePreferences({ useLastProjectForNewThreads: value });
        }}
      />
    </SettingsSection>
  );
}

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled"
  | "mcpGatewayEnabled";

/** One switch per connected machine that offers the beta, since each machine's own setting decides. */
function MachineBetaSection({
  title,
  icon,
  capability,
  setting,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability?: "fastWorktreeCheckout" | "threadGroups";
  readonly setting: MachineBetaSetting;
  readonly description: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig != null &&
      (capability === undefined ||
        environment.serverConfig.environment.capabilities[capability] === true),
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `${setting} beta update`,
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Beta: ${{ feature: title }}`}>
        {supported.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, setting);
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon={icon}
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt`Managed by ${{ organization: policy?.organization }}.`,
                  }
                : {})}
              value={environment.serverConfig?.settings[setting] === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: {
                    patch: { [setting]: value },
                  },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}
