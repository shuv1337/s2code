import { useAtomValue } from "@effect/atom-react";
import { selectLeadConversation } from "@t3tools/client-runtime/state/lead-presentation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ComponentProps, useLayoutEffect } from "react";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import type { TimelineEntriesInput, TimelineEntry } from "../../session-logic";
import { useThreadNodes, useTimelineVisibleTurnItems } from "../../state/entities";
import { leadShowFullActivityAtom } from "../../state/leadActivityStore";
import { leadSupervision } from "../../state/threads";
import {
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
} from "../ChatView.logic";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { MessagesTimeline } from "./MessagesTimeline";

/**
 * The timeline with the streamed text. ChatView reads the thread through its quiet
 * atoms, which hold through text deltas; this reads the live turn items, so a
 * reasoning delta re-renders the timeline without re-rendering ChatView. Streamed
 * assistant text reaches only its own row, through useAssistantMessageText.
 */
export function ThreadTimeline({
  threadDetailRef,
  entriesInput,
  draftEntries,
  activeThreadKey,
  syncing,
  detailLoading,
  ...timelineProps
}: Omit<ComponentProps<typeof MessagesTimeline>, "timelineEntries"> & {
  /** Null until the thread's detail may load; see resolveThreadDetailRef. */
  threadDetailRef: ScopedThreadRef | null;
  /** Without the nodes: every tool call replaces them, so the timeline reads them itself. */
  entriesInput: Omit<TimelineEntriesInput, "visibleTurnItems" | "nodes">;
  /** A local draft's optimistic rows; null for a server thread. */
  draftEntries: ReadonlyArray<TimelineEntry> | null;
  activeThreadKey: string | null;
  syncing: boolean;
  detailLoading: boolean;
}) {
  const rawVisibleTurnItems = useTimelineVisibleTurnItems(threadDetailRef);
  const activeLeadBinding = useAtomValue(leadSupervision.activeLeadBindingAtom(threadDetailRef));
  const showFullActivity = useAtomValue(leadShowFullActivityAtom(activeThreadKey));
  const visibleTurnItems = selectLeadConversation(
    rawVisibleTurnItems,
    activeLeadBinding,
    showFullActivity,
  ).items;
  const nodes = useThreadNodes(threadDetailRef);
  const timelineCacheKey =
    activeThreadKey !== null && activeLeadBinding !== null && !showFullActivity
      ? `${activeThreadKey}:quiet:${activeLeadBinding.generation}`
      : activeThreadKey;
  const remembered = peekRememberedThreadTimeline<ReadonlyArray<TimelineEntry>>(timelineCacheKey);
  const serverEntries = useIncrementalTimelineEntries(
    timelineCacheKey,
    {
      ...entriesInput,
      nodes,
      visibleTurnItems,
    },
    remembered,
  );
  const entries = draftEntries ?? serverEntries;
  const displayedEntries = resolveThreadSwitchTimeline({
    loading: entries.length === 0 && syncing,
    activeThreadKey: timelineCacheKey,
    nextEntries: entries,
    rememberedForActive: remembered,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the committed ready timeline in the module-level cache used during thread switches
  useLayoutEffect(() => {
    if (detailLoading || entries.length === 0 || timelineHasEphemeralPreviewUrls(entries)) {
      return;
    }
    rememberReadyThreadTimeline({ threadKey: timelineCacheKey, entries });
  }, [timelineCacheKey, detailLoading, entries]);
  return (
    <FileLinkOpenerContext value={openFileLinkFromChat}>
      <MessagesTimeline {...timelineProps} syncing={syncing} timelineEntries={displayedEntries} />
    </FileLinkOpenerContext>
  );
}
