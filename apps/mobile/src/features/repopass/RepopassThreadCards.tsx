import { useAtomValue } from "@effect/atom-react";
import { isQuestionOfThread } from "@t3tools/client-runtime/repopass/model";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ScrollView, View } from "react-native";
import Animated, { type DerivedValue, useAnimatedStyle } from "react-native-reanimated";

import { repopass } from "../../state/repopass";
import { RepopassCard } from "./RepopassCard";

/** The questions of a thread and, in the root thread, those of its workers. */
export function RepopassThreadCards({
  threadRef,
  maxHeight,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly maxHeight: DerivedValue<number>;
}) {
  const { requests } = useAtomValue(repopass.stateAtom);
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: maxHeight.value }));
  const mine =
    threadRef === null ? [] : requests.filter((request) => isQuestionOfThread(request, threadRef));
  if (mine.length === 0) return null;
  return (
    <Animated.View style={heightStyle} className="overflow-hidden">
      <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled style={{ flexShrink: 1 }}>
        {mine.map((request) => (
          <View key={request.id} className="mx-3.5 my-2">
            <RepopassCard request={request} />
          </View>
        ))}
      </ScrollView>
    </Animated.View>
  );
}
