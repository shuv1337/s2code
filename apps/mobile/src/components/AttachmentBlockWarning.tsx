import { View } from "react-native";

import { cn } from "../lib/cn";
import { AppText as Text } from "./ui/AppText";
import { SymbolView } from "./ui/AppSymbol";

/** Says why the attachments above it keep the message or answer from being sent. */
export function AttachmentBlockWarning(props: {
  readonly reason: string;
  readonly className?: string;
}) {
  return (
    <View className={cn("flex-row items-center gap-1.5", props.className)}>
      <SymbolView
        name="exclamationmark.triangle"
        size={13}
        tintColorClassName="accent-warning-foreground"
        type="monochrome"
      />
      <Text accessibilityRole="alert" className="min-w-0 flex-1 text-xs text-warning-foreground">
        {props.reason}
      </Text>
    </View>
  );
}
