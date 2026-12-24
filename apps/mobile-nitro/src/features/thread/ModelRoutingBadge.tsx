import { useAtomValue } from "@effect/atom-react";
import { threadModelRoutingLabel } from "@t3tools/client-runtime/model-alias-picker";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

const selectLabel = (thread: EnvironmentThread | null) =>
  threadModelRoutingLabel(thread?.projection.thread);
const selectRationale = (thread: EnvironmentThread | null) =>
  thread?.projection.thread.modelRouting?.rationale;

export function ModelRoutingBadge(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const theme = useTheme();
  const atom = environmentThreadDetails.threadAtom(props.threadRef);
  const label = useAtomValue(atom, selectLabel);
  const rationale = useAtomValue(atom, selectRationale);
  if (label === null || rationale === undefined) return null;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16 }}>
      <Pressable
        onPress={() => void showAlert(m(msg("Model routing")), rationale)}
        layout={{
          alignSelf: "flex-start",
          maxWidth: "100%",
          justifyContent: "center",
          minHeight: 32,
          paddingLeft: 8,
          paddingRight: 8,
        }}
        style={{ background: theme.groupedCard, cornerRadius: 8 }}
      >
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.secondary}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
        >
          {label}
        </Text>
      </Pressable>
    </View>
  );
}
