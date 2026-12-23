import { visibleModelAliases } from "@t3tools/client-runtime/model-alias-picker";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import type { MessageResolver } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export type ModelAliasRowData = {
  readonly name: string;
  readonly description: string | undefined;
  readonly selected: boolean;
};

export function buildModelAliasRows(
  settings: Parameters<typeof visibleModelAliases>[0],
  query: string,
  selected: string | undefined,
  resolve: MessageResolver,
) {
  const aliases = visibleModelAliases(settings, query);
  if (aliases.length === 0) return [];
  return [
    {
      type: "header" as const,
      key: "model-aliases-heading",
      data: { title: resolve(msg("Model aliases")), driver: null, iconUrl: null, icon: null },
    },
    ...aliases.map(({ name, description }) => ({
      type: "alias" as const,
      key: `alias:${name}`,
      data: { name, description, selected: name === selected },
    })),
  ];
}

export function equalModelAliasRows(
  { data: left }: { readonly data: ModelAliasRowData },
  { data: right }: { readonly data: ModelAliasRowData },
) {
  return (
    left.name === right.name &&
    left.description === right.description &&
    left.selected === right.selected
  );
}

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
