import { useAtomValue } from "@effect/atom-react";
import {
  pendingCardHostEnvironmentId,
  scopedPendingCardKey,
  type ScopedLeadPendingCard,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent } from "nitro-ui-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { childThreadApprovalsAtom, leadPendingCardsAtom } from "../../state/threads.ts";
import { LeadPendingRequests } from "./LeadPendingRequests.tsx";
import { openThreadLink } from "./MessageMarkdown.tsx";

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval, question, secret, and sign-in
 * requests from child/supervised threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const leadCards = useAtomValue(leadPendingCardsAtom(props.threadRef));
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  if (leadCards.length === 0 && approvals.length === 0) return null;

  const cards: ScopedLeadPendingCard[] = [...leadCards];
  const seenKeys = new Set(cards.map((card) => card.key));
  for (const entry of approvals) {
    const key = scopedPendingCardKey(
      entry.thread.environmentId,
      entry.thread.threadId,
      "approval",
      entry.approval.requestId,
    );
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    cards.push({
      kind: "approval",
      key,
      target: {
        environmentId: entry.thread.environmentId,
        projectId: "" as ProjectId,
        threadId: entry.thread.threadId,
        kind: "approval",
        requestId: entry.approval.requestId,
        revision: entry.approval.createdAt,
      },
      thread: {
        environmentId: entry.thread.environmentId,
        id: entry.thread.threadId,
        title: entry.title,
      } as EnvironmentThreadShell,
      title: entry.title,
      approval: entry.approval,
      createdAt: entry.approval.createdAt,
    });
  }

  // Keep one stable ScrollView hierarchy across 1 -> N cards so arriving cards never remount an active form.
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ maxHeight: 280 }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>
        <LeadPendingRequests
          cards={cards}
          hostLabel={(card) => {
            const host = pendingCardHostEnvironmentId(card, props.threadRef.environmentId);
            return host === null ? null : (catalog.entries.get(host)?.target.label ?? host);
          }}
          onOpenThread={(card) =>
            openThreadLink(navigation, props.threadRef, {
              environmentId: card.target.environmentId,
              threadId: card.target.threadId,
            })
          }
        />
      </ScrollViewContent>
    </ScrollView>
  );
}
