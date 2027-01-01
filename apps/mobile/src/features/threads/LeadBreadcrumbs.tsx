import { useAtomValue } from "@effect/atom-react";
import {
  leadBreadcrumbFreshnessLabel,
  leadBreadcrumbOpenRef,
  leadBreadcrumbsLabel,
  leadBreadcrumbTitle,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { Fragment } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { leadBreadcrumbsAtom } from "../../state/threads";
import { useOpenThreadLink } from "./useOpenThreadLink";

/** The leads above this thread, outermost first; each one this app can reach opens its thread. */
export function LeadBreadcrumbs(props: { readonly threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const m = useMessages();
  const crumbs = useAtomValue(leadBreadcrumbsAtom(props.threadRef));
  const openThread = useOpenThreadLink(props.threadRef?.environmentId ?? null);
  if (crumbs.length === 0) return null;

  return (
    <View
      accessibilityLabel={m(leadBreadcrumbsLabel)}
      className="mx-3.5 mb-1.5 flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1"
    >
      <Text className="text-xs text-foreground-muted">{m(leadBreadcrumbsLabel)}</Text>
      {crumbs.map((crumb, index) => {
        const title = leadBreadcrumbTitle(crumb, m);
        const freshness = leadBreadcrumbFreshnessLabel(crumb, m);
        const label = freshness === null ? title : `${title} · ${freshness}`;
        const ref = leadBreadcrumbOpenRef(crumb);
        return (
          <Fragment key={crumb.key}>
            {index > 0 ? (
              <SymbolView name="chevron.right" size={10} tintColorClassName="accent-icon-subtle" />
            ) : null}
            {ref === null ? (
              <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
                {label}
              </Text>
            ) : (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={gt`Open ${{ title }}`}
                hitSlop={8}
                onPress={() => openThread(ref, title)}
                className="shrink py-0.5"
              >
                <Text className="font-t3-medium text-xs text-foreground" numberOfLines={1}>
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
