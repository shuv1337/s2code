import {
  findModelAlias,
  type ModelAliasOption,
  visibleModelAliases,
} from "@t3tools/client-runtime/model-alias-picker";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ChoiceRow } from "./ThreadSettingsRows";

export function useModelAliasStaging(input: {
  readonly settings: Parameters<typeof findModelAlias>[0];
  readonly appliedAlias: string | undefined;
  readonly concreteModelStaged: boolean;
  readonly searchQuery: string;
  readonly onStageAlias: () => void;
  readonly onCommitAlias: ((name: string) => void) | undefined;
}) {
  const [pendingAlias, setPendingAlias] = useState<string>();
  const activePendingAlias = findModelAlias(input.settings, pendingAlias)?.name;
  const displayedAlias = input.concreteModelStaged
    ? undefined
    : (activePendingAlias ?? input.appliedAlias);
  const aliases = visibleModelAliases(input.settings, input.searchQuery);
  return {
    activePendingAlias,
    displayedAlias,
    clearPendingAlias: () => setPendingAlias(undefined),
    commitAlias: () => {
      if (activePendingAlias === undefined) return false;
      void Haptics.selectionAsync();
      input.onCommitAlias?.(activePendingAlias);
      return true;
    },
    section:
      aliases.length > 0 ? (
        <ModelAliasSection
          aliases={aliases}
          selectedAlias={displayedAlias}
          onSelectAlias={(name) => {
            void Haptics.selectionAsync();
            input.onStageAlias();
            setPendingAlias(name === input.appliedAlias ? undefined : name);
          }}
        />
      ) : null,
  };
}

function ModelAliasSection(props: {
  readonly aliases: ReadonlyArray<ModelAliasOption>;
  readonly selectedAlias: string | undefined;
  readonly onSelectAlias: (name: string) => void;
}) {
  const gt = useGT();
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
