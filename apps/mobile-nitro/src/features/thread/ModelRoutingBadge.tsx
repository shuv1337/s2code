import { useAtomValue } from "@effect/atom-react";
import { threadModelRoutingLabel } from "@t3tools/client-runtime/model-alias-picker";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

export function ModelRoutingBadge(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const theme = useTheme();
  const atom = environmentThreadDetails.threadAtom(props.threadRef);
  const label = useAtomValue(atom, (thread) => threadModelRoutingLabel(thread?.projection.thread));
  const rationale = useAtomValue(
    atom,
    (thread) => thread?.projection.thread.modelRouting?.rationale,
  );
  if (label === null || rationale === undefined) return null;
  return (
    <Pressable
      onPress={() => void showAlert(m(msg("Model routing")), rationale)}
      layout={{
        alignSelf: "flex-start",
        maxWidth: "100%",
        justifyContent: "center",
        minHeight: 32,
        paddingLeft: 8,
        paddingRight: 8,
        marginLeft: 16,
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
  );
}
