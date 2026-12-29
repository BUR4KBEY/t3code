import {
  groupIconColorLabels,
  groupIconNames,
  type IconDraft,
} from "@t3tools/client-runtime/thread-group-editor";
import { ProjectIconColor } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { MenuOverlay } from "./MenuButton.tsx";
import { CustomIcon } from "./ProjectFavicon.tsx";
import { useTheme } from "./theme.ts";

const tile = { width: 44, height: 44, justifyContent: "center", alignItems: "center" } as const;
const grid = { flexDirection: "row", flexWrap: "wrap" } as const;

/**
 * The field, colors and icons of the draft's mode. A hook, not a component: a lazy page draws each
 * block of a fragment as its own cell.
 */
export function useIconPicker(
  draft: IconDraft,
  onChange: (patch: Partial<IconDraft>) => void,
): ReactNode {
  const theme = useTheme();
  const m = useMessages();
  const [search, setSearch] = useState("");
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide"
      ? m(msg("Search"))
      : draft.mode === "emoji"
        ? m(msg("Emoji"))
        : m(msg("Letters"));
  const names = draft.mode === "lucide" ? groupIconNames(search) : [];
  const tileButton = (title: string, selected: boolean, onPress: () => void) => (
    <MenuOverlay
      items={[]}
      onSelect={() => {}}
      onPress={onPress}
      accessibilityTitle={
        selected ? m(msg`${{ title }} (selected)`) : m(msg`${{ title }} (not selected)`)
      }
    />
  );
  const inputStyle = { background: theme.inputBackground, cornerRadius: 12 };
  return (
    <>
      <View layout={{ paddingHorizontal: 12 }} style={inputStyle}>
        <TextInput
          key={draft.mode}
          layout={{ height: 48 }}
          placeholder={inputLabel}
          defaultValue={draft.mode === "lucide" ? search : draft[field]}
          onTextChanged={({ text }) =>
            draft.mode === "lucide" ? setSearch(text) : onChange({ [field]: text })
          }
        />
      </View>
      {draft.mode !== "emoji" ? (
        <View layout={grid}>
          {ProjectIconColor.literals.map((color) => (
            <View key={color} layout={tile}>
              <View
                layout={{
                  width: 32,
                  height: 32,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: draft.color === color ? 2 : 0,
                }}
                style={{ borderColor: PROJECT_ICON_COLORS[color], cornerRadius: 16 }}
              >
                <View
                  layout={{ width: 24, height: 24 }}
                  style={{ cornerRadius: 12, background: PROJECT_ICON_COLORS[color] }}
                />
              </View>
              {tileButton(m(groupIconColorLabels[color]), draft.color === color, () =>
                onChange({ color, iconName: draft.iconName ?? "folder-code" }),
              )}
            </View>
          ))}
        </View>
      ) : null}
      {draft.mode === "lucide" ? (
        <View layout={grid}>
          {names.length === 0 ? (
            <Text color={theme.muted} fontSize={14}>
              {m(msg("No results"))}
            </Text>
          ) : null}
          {names.map((name) => (
            <View key={name} layout={tile} style={draft.iconName === name ? inputStyle : {}}>
              <CustomIcon icon={{ kind: "lucide", name, color: draft.color }} size={22} />
              {tileButton(name, draft.iconName === name, () => onChange({ iconName: name }))}
            </View>
          ))}
        </View>
      ) : null}
    </>
  );
}
