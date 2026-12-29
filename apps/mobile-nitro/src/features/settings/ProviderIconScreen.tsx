import {
  type ProviderInstanceDescription,
  withProviderIcon,
} from "@t3tools/client-runtime/provider-instance-settings";
import { draftedIcon, iconDraft } from "@t3tools/client-runtime/thread-group-editor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceIcon } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useIconPicker } from "../../ui/IconPicker.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { readProviderEditor } from "./providerEditor.ts";
import { pickProviderIcon } from "./providerIconImage.ts";
import { FormPage, useFormSave } from "./ProviderSecretScreens.tsx";

/** The provider's own icon, as a sheet over its page. */
export function ProviderIconScreen() {
  const { environmentId, instanceId } = useRoute().params as SettingsRoutes["ProviderIcon"];
  const [description] = useState(() => readProviderEditor(environmentId, instanceId)?.description);
  return description === undefined ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <IconForm environmentId={environmentId} description={description} />
  );
}

function IconForm(props: {
  readonly environmentId: EnvironmentId;
  readonly description: ProviderInstanceDescription;
}) {
  const m = useMessages();
  const { instance, name, provider, row } = props.description;
  const saved = instance.icon;
  const savedGlyph = saved?.kind === "image" ? undefined : saved;
  const { saving, problem, setProblem, submit } = useFormSave(props.environmentId, row.instanceId);
  const [mode, setMode] = useState<ProviderInstanceIcon["kind"]>(saved?.kind ?? "lucide");
  const [draft, setDraft] = useState(() => iconDraft(savedGlyph, name));
  const [image, setImage] = useState(saved?.kind === "image" ? saved : undefined);
  const [picking, setPicking] = useState(false);
  const picker = useIconPicker(draft, (patch) => {
    setDraft((current) => ({ ...current, ...patch }));
    setProblem(null);
  });
  const icon = mode === "image" ? image : draftedIcon(draft, savedGlyph);
  const chooseImage = async () => {
    setPicking(true);
    const picked = await pickProviderIcon();
    setPicking(false);
    if (picked === undefined) return;
    if (picked?.kind === "image") setImage(picked);
    setProblem(picked === null ? m(msg("Couldn't use this image. Try another one.")) : null);
  };
  return (
    <FormPage
      title={m(msg("Provider icon"))}
      saving={saving}
      saveDisabled={!icon || picking}
      onSave={() => {
        if (!icon) return;
        void submit((latest) => ({ next: withProviderIcon(latest.instance, icon) }));
      }}
    >
      <View key="preview" layout={{ alignItems: "center" }}>
        <ProviderIcon
          driver={row.driver}
          icon={icon ?? undefined}
          iconUrl={provider?.iconUrl}
          size={40}
        />
      </View>
      <SegmentedControl
        key="mode"
        options={[
          { value: "lucide", label: m(msg("Icon")) },
          { value: "emoji", label: m(msg("Emoji")) },
          { value: "monogram", label: m(msg("Monogram")) },
          { value: "image", label: m(msg("Image")) },
        ]}
        selected={mode}
        onSelect={(next) => {
          setMode(next);
          if (next !== "image") setDraft((current) => ({ ...current, mode: next }));
          setProblem(null);
        }}
      />
      {mode === "image" ? (
        <Button
          key="choose"
          fullWidth
          icon="photo"
          label={m(msg("Choose image"))}
          disabled={saving || picking}
          onPress={() => void chooseImage()}
        />
      ) : (
        picker
      )}
      {problem === undefined ? null : (
        <Note key="problem" tone="danger">
          {problem}
        </Note>
      )}
      {saved === undefined ? null : (
        <GroupedSection key="default">
          <ActionRow
            icon="arrow.uturn.backward"
            title={m(msg("Use default icon"))}
            disabled={saving}
            onPress={() =>
              void submit((latest) => ({ next: withProviderIcon(latest.instance, undefined) }))
            }
          />
        </GroupedSection>
      )}
    </FormPage>
  );
}
