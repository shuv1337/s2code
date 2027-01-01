import { useAtomValue } from "@effect/atom-react";
import {
  leadBreadcrumbFreshnessLabel,
  leadBreadcrumbOpenRef,
  leadBreadcrumbsLabel,
  leadBreadcrumbTitle,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Fragment } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { leadBreadcrumbsAtom } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { openThreadLink } from "./MessageMarkdown.tsx";

/** apps/mobile's LeadBreadcrumbs: the leads above this thread, outermost first; each one this app can reach opens its thread. */
export function LeadBreadcrumbs(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const crumbs = useAtomValue(leadBreadcrumbsAtom(props.threadRef));
  if (crumbs.length === 0) return null;

  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        columnGap: 6,
        rowGap: 2,
        paddingLeft: 4,
        paddingRight: 4,
      }}
    >
      <Text fontSize={12} color={theme.muted}>
        {m(leadBreadcrumbsLabel)}
      </Text>
      {crumbs.map((crumb, index) => {
        const title = leadBreadcrumbTitle(crumb, m);
        const freshness = leadBreadcrumbFreshnessLabel(crumb, m);
        const label = freshness === null ? title : `${title} · ${freshness}`;
        const ref = leadBreadcrumbOpenRef(crumb);
        return (
          <Fragment key={crumb.key}>
            {index > 0 ? <Icon name="chevron.right" size={10} color={theme.iconSubtle} /> : null}
            {ref === null ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
                {label}
              </Text>
            ) : (
              <Pressable
                onPress={() => openThreadLink(navigation, props.threadRef, ref)}
                accessibilityTitle={m(msg`Open ${{ title }}`)}
                layout={{ flexShrink: 1, paddingTop: 2, paddingBottom: 2 }}
              >
                <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
                  {label}
                </Text>
              </Pressable>
            )}
          </Fragment>
        );
      })}
    </View>
  );
}
