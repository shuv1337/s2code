import { useAtomValue } from "@effect/atom-react";
import { threadModelRoutingLabel } from "@t3tools/client-runtime/model-alias-picker";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { environmentThreadDetails } from "../../state/threads";

export function ModelRoutingBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const atom = environmentThreadDetails.threadAtom(props);
  const label = useAtomValue(atom, (thread) => threadModelRoutingLabel(thread?.projection.thread));
  const rationale = useAtomValue(
    atom,
    (thread) => thread?.projection.thread.modelRouting?.rationale,
  );
  if (label === null || rationale === undefined) return null;
  return (
    <View className="mb-1.5 px-4">
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Show model routing details`}
        className="min-h-[32px] max-w-full self-start justify-center rounded-lg bg-subtle px-2 active:opacity-70"
        onPress={() => Dialog.alert(gt`Model routing`, rationale)}
      >
        <Text numberOfLines={1} className="text-xs font-t3-medium text-foreground-muted">
          {label}
        </Text>
      </Pressable>
    </View>
  );
}
