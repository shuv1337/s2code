import { useAtomValue } from "@effect/atom-react";
import {
  deriveLeadStatus,
  selectLeadConversation,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { EyeIcon, EyeOffIcon, UsersIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useTimelineVisibleTurnItems } from "../../state/entities";
import {
  leadShowFullActivityAtom,
  leadShowFullActivityMapAtom,
  withLeadFullActivityToggled,
} from "../../state/leadActivityStore";
import { leadSupervision, leadWorkersAtom } from "../../state/threads";
import { Button } from "../ui/button";

export function LeadStatusLine(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly threadKey: string | null;
  readonly onOpenWorkers?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const binding = useAtomValue(leadSupervision.activeLeadBindingAtom(props.threadRef));
  const workers = useAtomValue(leadWorkersAtom(props.threadRef));
  const showFullActivity = useAtomValue(leadShowFullActivityAtom(props.threadKey));
  const visibleTurnItems = useTimelineVisibleTurnItems(props.threadRef);

  if (binding === null) return null;

  const status = deriveLeadStatus(workers, m);
  const quiet = selectLeadConversation(visibleTurnItems, binding, showFullActivity);
  const collapsed = !showFullActivity && quiet.hiddenCount > 0;

  if (status === null && !collapsed && !showFullActivity) return null;

  const hiddenCount = quiet.hiddenCount;
  const toggleLabel = showFullActivity
    ? gt`Hide activity`
    : collapsed
      ? gt`${plural(
          { count: hiddenCount },
          {
            one: part`Show full activity (${{ count: hiddenCount }} hidden)`,
            other: part`Show full activity (${{ count: hiddenCount }} hidden)`,
          },
        )}`
      : gt`Show full activity`;

  return (
    <div
      data-testid="lead-status-line"
      className="mb-1.5 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        {status !== null ? (
          <>
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                status.needsUser
                  ? "bg-info"
                  : status.failed
                    ? "bg-destructive"
                    : status.working
                      ? "bg-foreground/60"
                      : "bg-muted-foreground/40",
              )}
            />
            <span className="min-w-0 truncate text-foreground">{status.label}</span>
          </>
        ) : (
          <span className="min-w-0 truncate">
            <T>Quiet lead view</T>
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {props.onOpenWorkers !== undefined && workers.totalCount > 0 ? (
          <Button size="xs" variant="ghost" onClick={props.onOpenWorkers}>
            <UsersIcon aria-hidden className="size-3.5" />
            <T>Workers</T>
          </Button>
        ) : null}
        {props.threadKey !== null && (collapsed || showFullActivity) ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              const key = props.threadKey;
              if (key === null) return;
              appAtomRegistry.update(leadShowFullActivityMapAtom, (current) =>
                withLeadFullActivityToggled(current, key),
              );
            }}
          >
            {showFullActivity ? (
              <EyeOffIcon aria-hidden className="size-3.5" />
            ) : (
              <EyeIcon aria-hidden className="size-3.5" />
            )}
            {toggleLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
