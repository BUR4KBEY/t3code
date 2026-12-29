import {
  groupIconColorLabels,
  groupIconNames,
  groupIconSvg,
  type IconDraft,
} from "@t3tools/client-runtime/thread-group-editor";
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { SvgXml } from "react-native-svg";

import { ProjectIconGlyphView } from "./ProjectFavicon";
import { AppText, AppTextInput } from "./ui/AppText";

export function PickedIcon({ icon, size }: { icon: ProjectIconOverride; size: number }) {
  return icon.kind === "lucide" ? (
    <SvgXml xml={groupIconSvg(icon)} width={size} height={size} />
  ) : (
    <ProjectIconGlyphView glyph={icon} size={size} />
  );
}

/** The fields under an icon editor's segments: search or text, colors, and the icons found. */
export function IconPickerFields({
  draft,
  onChange,
}: {
  readonly draft: IconDraft;
  readonly onChange: (change: Partial<IconDraft>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [search, setSearch] = useState("");
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide" ? gt`Search` : draft.mode === "emoji" ? gt`Emoji` : gt`Letters`;
  const names = draft.mode === "lucide" ? groupIconNames(search) : [];
  return (
    <>
      <AppTextInput
        key={draft.mode}
        className="min-h-12 rounded-xl bg-subtle px-4 text-base"
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel={inputLabel}
        placeholder={inputLabel}
        value={draft.mode === "lucide" ? search : draft[field]}
        onChangeText={(value) =>
          draft.mode === "lucide" ? setSearch(value) : onChange({ [field]: value })
        }
      />
      {draft.mode !== "emoji" ? (
        <View className="flex-row flex-wrap">
          {ProjectIconColor.literals.map((color) => (
            <Pressable
              key={color}
              accessibilityRole="button"
              accessibilityLabel={m(groupIconColorLabels[color])}
              accessibilityState={{ selected: draft.color === color }}
              className="size-[44px] items-center justify-center"
              onPress={() => onChange({ color, iconName: draft.iconName ?? "folder-code" })}
            >
              <View
                className="size-8 items-center justify-center rounded-full"
                style={{
                  borderColor: PROJECT_ICON_COLORS[color],
                  borderWidth: draft.color === color ? 2 : 0,
                }}
              >
                <View
                  className="size-6 rounded-full"
                  style={{ backgroundColor: PROJECT_ICON_COLORS[color] }}
                />
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}
      {draft.mode === "lucide" ? (
        <View className="flex-row flex-wrap">
          {names.length === 0 ? (
            <AppText className="text-sm text-foreground-muted">{gt`No results`}</AppText>
          ) : null}
          {names.map((name) => (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityLabel={name}
              accessibilityState={{ selected: draft.iconName === name }}
              className={
                draft.iconName === name
                  ? "size-[44px] items-center justify-center rounded-xl bg-subtle"
                  : "size-[44px] items-center justify-center"
              }
              onPress={() => onChange({ iconName: name })}
            >
              <PickedIcon icon={{ kind: "lucide", name, color: draft.color }} size={22} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </>
  );
}
