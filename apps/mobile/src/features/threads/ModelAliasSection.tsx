import type { ModelAliasOption } from "@t3tools/client-runtime/model-alias-picker";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ChoiceRow } from "./ThreadSettingsRows";

export function ModelAliasSection(props: {
  readonly aliases: ReadonlyArray<ModelAliasOption>;
  readonly selectedAlias: string | undefined;
  readonly onSelectAlias: (name: string) => void;
}) {
  const gt = useGT();
  if (props.aliases.length === 0) return null;
  return (
    <View className="mx-4 mb-3">
      <Text
        accessibilityRole="header"
        className="px-4 pb-2 pt-2 text-sm font-t3-medium text-foreground-muted"
      >
        {gt`Model aliases`}
      </Text>
      <View className="overflow-hidden rounded-2xl">
        {props.aliases.map(({ name, description }, index) => (
          <ChoiceRow
            key={name}
            label={name}
            {...(description === undefined ? {} : { description })}
            selected={props.selectedAlias === name}
            onPress={() => props.onSelectAlias(name)}
            isLast={index === props.aliases.length - 1}
          />
        ))}
      </View>
    </View>
  );
}
