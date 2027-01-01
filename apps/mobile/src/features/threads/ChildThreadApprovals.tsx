import { useAtomValue } from "@effect/atom-react";
import {
  pendingCardHostEnvironmentId,
  scopedPendingCardKey,
  type ScopedLeadPendingCard,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ScrollView, type ColorValue } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";

import { childThreadApprovalsAtom, leadPendingCardsAtom } from "../../state/threads";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { LeadPendingRequests } from "./LeadPendingRequests";
import { useOpenThreadLink } from "./useOpenThreadLink";

export function ChildThreadApprovals({
  threadRef,
  maxHeight,
  iconColor,
}: {
  threadRef: ScopedThreadRef | null;
  maxHeight: DerivedValue<number>;
  iconColor?: ColorValue | undefined;
}) {
  const leadCards = useAtomValue(leadPendingCardsAtom(threadRef));
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: Math.min(320, maxHeight.value / 2) }));
  const openThread = useOpenThreadLink(threadRef?.environmentId ?? null);
  const environmentLabels = useSavedEnvironmentLabels();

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

  return (
    <Animated.View style={heightStyle} className="overflow-hidden">
      <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled style={{ flexShrink: 1 }}>
        <LeadPendingRequests
          cards={cards}
          iconColor={iconColor}
          hostLabel={(card) => {
            const host = pendingCardHostEnvironmentId(card, threadRef?.environmentId ?? null);
            return host === null ? null : (environmentLabels.get(host) ?? host);
          }}
          onOpenThread={(card) =>
            openThread(
              { environmentId: card.target.environmentId, threadId: card.target.threadId },
              card.title,
            )
          }
        />
      </ScrollView>
    </Animated.View>
  );
}
