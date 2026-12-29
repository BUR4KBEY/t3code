import { draftedIcon, iconDraft } from "@t3tools/client-runtime/thread-group-editor";
import type { ProviderInstanceIcon } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard, View } from "react-native";

import { IconPickerFields } from "../../components/IconPicker";
import { ProviderIcon } from "../../components/ProviderIcon";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { pickProviderIcon } from "../../lib/providerIconPicker";

/** Picks the icon a provider shows instead of its own logo. */
export function ProviderIconSheet(props: {
  readonly provider: string;
  readonly iconUrl: string | undefined;
  readonly name: string;
  readonly icon: ProviderInstanceIcon | undefined;
  readonly disabled: boolean;
  /** Undefined brings the provider's own logo back. Resolves whether it was saved. */
  readonly onSave: (icon: ProviderInstanceIcon | undefined) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { icon, disabled } = props;
  const glyph = icon?.kind === "image" ? undefined : icon;
  const [draft, setDraft] = useState(() => iconDraft(glyph, props.name));
  const [image, setImage] = useState(icon?.kind === "image" ? icon : undefined);
  const [showsImage, setShowsImage] = useState(image !== undefined);
  const [choosing, setChoosing] = useState(false);
  const [unusable, setUnusable] = useState(false);
  const [saving, setSaving] = useState(false);
  const next = showsImage ? image : draftedIcon(draft, glyph);

  const chooseImage = async () => {
    setChoosing(true);
    setUnusable(false);
    const picked = await pickProviderIcon().catch(() => null);
    setChoosing(false);
    if (picked === null) setUnusable(true);
    else if (picked?.kind === "image") setImage(picked);
  };
  const submit = async (saved: ProviderInstanceIcon | undefined) => {
    Keyboard.dismiss();
    setSaving(true);
    const done = await props.onSave(saved);
    setSaving(false);
    if (done) props.onClose();
  };

  return (
    <Sheet
      title={gt`Provider icon`}
      fullHeight
      dismissDisabled={saving}
      confirm={{
        label: gt`Save`,
        loading: saving,
        disabled: !next || disabled || choosing,
        onPress: () => {
          if (next) void submit(next);
        },
      }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        <View className="items-center">
          <ProviderIcon
            provider={props.provider}
            iconUrl={props.iconUrl}
            icon={next ?? undefined}
            size={48}
          />
        </View>
        <SegmentedControl
          options={[
            { value: "lucide", label: gt`Icon` },
            { value: "emoji", label: gt`Emoji` },
            { value: "monogram", label: gt`Monogram` },
            { value: "image", label: gt`Image` },
          ]}
          selected={showsImage ? "image" : draft.mode}
          onSelect={(mode) => {
            setShowsImage(mode === "image");
            if (mode !== "image") setDraft({ ...draft, mode });
          }}
        />
        {showsImage ? (
          <ListSection
            problem={unusable ? gt`Couldn't use this image. Try another one.` : undefined}
          >
            <ListActionRow
              icon="photo"
              label={gt`Choose image`}
              loading={choosing}
              disabled={disabled || saving}
              onPress={() => void chooseImage()}
            />
          </ListSection>
        ) : (
          <IconPickerFields
            draft={draft}
            onChange={(change) => setDraft((current) => ({ ...current, ...change }))}
          />
        )}
        {icon ? (
          <ListSection>
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Use default icon`}
              disabled={disabled || saving || choosing}
              onPress={() => void submit(undefined)}
            />
          </ListSection>
        ) : null}
      </SheetFormScrollView>
    </Sheet>
  );
}
