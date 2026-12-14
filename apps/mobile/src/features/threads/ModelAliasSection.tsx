import {
  findModelAlias,
  type ModelAliasOption,
  visibleModelAliases,
} from "@t3tools/client-runtime/model-alias-picker";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

/** Aliases pick the next turn's model on the server; choosing one applies it right away. */
export function useModelAliasSection(input: {
  readonly settings: Parameters<typeof findModelAlias>[0];
  readonly appliedAlias: string | undefined;
  readonly searchQuery: string;
  readonly onSelectAlias: (name: string) => void;
}) {
  const aliases = visibleModelAliases(input.settings, input.searchQuery);
  return aliases.length > 0 ? (
    <ModelAliasSection
      aliases={aliases}
      selectedAlias={findModelAlias(input.settings, input.appliedAlias)?.name}
      onSelectAlias={(name) => {
        void Haptics.selectionAsync();
        input.onSelectAlias(name);
      }}
    />
  ) : null;
}

function ModelAliasSection(props: {
  readonly aliases: ReadonlyArray<ModelAliasOption>;
  readonly selectedAlias: string | undefined;
  readonly onSelectAlias: (name: string) => void;
}) {
  const gt = useGT();
  return (
    <View className="mb-2">
      <View accessibilityRole="header" className="px-[14px] pt-[5px] pb-[6px]">
        <Text className="text-xs font-t3-semibold text-foreground-muted">{gt`Model aliases`}</Text>
      </View>
      {props.aliases.map(({ name, description }) => {
        const selected = props.selectedAlias === name;
        return (
          <Pressable
            key={name}
            accessibilityLabel={description ? `${name}. ${description}` : name}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            onPress={() => props.onSelectAlias(name)}
            className={cn(
              "mx-[8px] mb-[2px] min-h-[48px] flex-row items-center gap-[8px] rounded-xl pl-[12px] pr-[12px] active:opacity-70",
              selected && "bg-grouped-card",
            )}
          >
            <View className="min-w-0 flex-1 py-1.5">
              <Text
                className={cn(
                  "text-base text-foreground",
                  selected ? "font-t3-semibold" : "font-t3-medium",
                )}
              >
                {name}
              </Text>
              {description ? (
                <Text className="text-xs text-foreground-muted">{description}</Text>
              ) : null}
            </View>
            {selected ? (
              <SymbolView
                name="checkmark"
                size={17}
                tintColorClassName="accent-icon"
                type="monochrome"
                weight="semibold"
              />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}
