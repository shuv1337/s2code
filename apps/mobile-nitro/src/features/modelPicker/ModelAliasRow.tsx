import { Text, View } from "nitro-ui-renderer";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export type ModelAliasRowData = {
  readonly name: string;
  readonly description: string | undefined;
  readonly selected: boolean;
};

export function ModelAliasRow(props: ModelAliasRowData & { readonly onPress: () => void }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 2 }}>
      <Pressable
        onPress={props.onPress}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 6,
          paddingBottom: 6,
          minHeight: 48,
        }}
        style={{
          background: props.selected ? theme.groupedCard : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            fontSize={16}
            fontWeight={props.selected ? "semibold" : "medium"}
            color={theme.foreground}
          >
            {props.name}
          </Text>
          {props.description ? (
            <Text fontSize={13} color={theme.secondary}>
              {props.description}
            </Text>
          ) : null}
        </View>
        {props.selected ? <Icon name="checkmark" size={13} color={theme.primaryText} /> : null}
      </Pressable>
    </View>
  );
}
