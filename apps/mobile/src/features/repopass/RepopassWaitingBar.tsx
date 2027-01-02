import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT } from "gt-react-native";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { repopass } from "../../state/repopass";
import { openSettings } from "../settings/settings-navigation";

/** Leads from the thread list to every question that waits. */
export function RepopassWaitingBar() {
  const gt = useGT();
  const navigation = useNavigation();
  const count = useAtomValue(repopass.stateAtom, ({ requests }) => requests.length);
  if (count === 0) return null;
  return (
    <View className="px-4 pb-2">
      <Button
        icon="key"
        size="compact"
        fullWidth
        label={gt`${plural(
          { count },
          {
            one: part`${{ count }} question waits for you`,
            other: part`${{ count }} questions wait for you`,
          },
        )}`}
        onPress={() => openSettings(navigation, "SettingsRepopass")}
      />
    </View>
  );
}
