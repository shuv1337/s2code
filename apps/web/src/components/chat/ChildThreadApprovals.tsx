import { useAtomValue } from "@effect/atom-react";
import {
  scopedPendingCardKey,
  type ScopedLeadPendingCard,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { childThreadApprovalsAtom, leadPendingCardsAtom } from "../../state/threads";
import { LeadPendingRequestsCard } from "./LeadPendingRequestsCard";

const EMPTY_LEAD_CARDS_ATOM = Atom.make<ReadonlyArray<ScopedLeadPendingCard>>([]);

export function ChildThreadApprovals({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  // Some isolated tests mock only `childThreadApprovalsAtom`; merge both deduplicated by scoped key.
  const leadCards = useAtomValue(
    leadPendingCardsAtom ? leadPendingCardsAtom(threadRef) : EMPTY_LEAD_CARDS_ATOM,
  );
  const childApprovals = useAtomValue(childThreadApprovalsAtom(threadRef));

  if (leadCards.length === 0 && childApprovals.length === 0) return null;

  const cards: ScopedLeadPendingCard[] = [...leadCards];
  const seenKeys = new Set(cards.map((card) => card.key));

  for (const entry of childApprovals) {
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
    <LeadPendingRequestsCard
      cards={cards}
      environmentId={threadRef?.environmentId ?? null}
      onOpenThread={onOpenThread}
    />
  );
}
