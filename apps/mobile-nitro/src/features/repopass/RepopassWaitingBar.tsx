import { useAtomValue } from "@effect/atom-react";
import { msg, part, plural } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { repopass } from "../../state/repopass.ts";
import { Button } from "../../ui/Button.tsx";

/** Leads from the thread list to every question that waits. */
export function RepopassWaitingBar() {
  const m = useMessages();
  const count = useAtomValue(repopass.stateAtom, ({ requests }) => requests.length);
  if (count === 0) return null;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 8 }}>
      <Button
        icon="key"
        compact
        fullWidth
        label={m(
          msg`${plural({ count }, { one: part`${{ count }} question waits for you`, other: part`${{ count }} questions wait for you` })}`,
        )}
        onPress={() => openAppLink({ kind: "settings", screen: { name: "Repopass" } })}
      />
    </View>
  );
}
