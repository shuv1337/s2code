import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { deriveLeadRowSubtitle } from "@t3tools/client-runtime/state/lead-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  projectOrchestratorThreadId,
  type EnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { GitForkIcon } from "lucide-react";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  projectOrchestrationDescription,
  projectOrchestratorDisplayTitle,
} from "@t3tools/client-runtime/state/project-orchestration";
import { leadWorkersAtom } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { resolveSidebarRowAccessibility, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
import {
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  RelativeTimeLabel,
  resolveSidebarThreadStatus,
  ThreadTopStatusLabel,
} from "./SidebarThreadRow";

const SidebarOrchestratorRow = memo(function SidebarOrchestratorRow(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly environmentMachine: EnvironmentMachineKind;
  readonly showEnvironmentLabel: boolean;
  readonly thread: EnvironmentThreadShell | null;
  readonly snoozeNow: string;
  readonly isActive: boolean;
  readonly isOpening: boolean;
  readonly jumpLabel: string | null;
  readonly onOpen: (environmentId: EnvironmentId) => void;
}) {
  const { environmentId, onOpen, thread } = props;
  const gt = useGT();
  const m = useMessages();
  const rowRef = scopeThreadRef(environmentId, projectOrchestratorThreadId(environmentId));
  const rowKey = scopedThreadKey(rowRef);
  const leadWorkers = useAtomValue(leadWorkersAtom(rowRef));
  const leadSubtitle = deriveLeadRowSubtitle(leadWorkers, m);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[rowKey]);
  const title = projectOrchestratorDisplayTitle(thread, m);
  const description = m(projectOrchestrationDescription);
  const statusInfo =
    thread === null
      ? null
      : resolveSidebarThreadStatus(
          thread,
          resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
          threadWokeAt(thread, { now: props.snoozeNow }),
          gt,
        );
  const environmentSubtitle = props.showEnvironmentLabel ? props.environmentLabel : null;
  const accessibility = resolveSidebarRowAccessibility({
    title,
    statusLabel: statusInfo?.topStatus?.label ?? null,
    projectDisplayName: environmentSubtitle,
    isActive: props.isActive,
  });

  const trailingStatus =
    thread !== null && statusInfo?.topStatus ? (
      <ThreadTopStatusLabel
        topStatus={statusInfo.topStatus}
        status={statusInfo.status}
        thread={thread}
      />
    ) : thread !== null && environmentSubtitle === null ? (
      <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
    ) : null;
  const handleMouseDown = (event: ReactMouseEvent) => {
    // Keep focus on the caller's surface until the server confirms the open.
    if (event.button === 0) {
      event.preventDefault();
    }
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen(environmentId);
    }
  };

  return (
    <li className="list-none py-0.5">
      <ThreadHoverCardTrigger
        card={
          <ThreadHoverCard title={title}>
            {props.environmentLabel ? (
              <div className="flex min-w-0 items-center gap-2">
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={props.environmentMachine}
                  className="size-3 shrink-0 text-muted-foreground"
                />
                <div
                  className="min-w-0 truncate text-foreground/75"
                  dir={textDirection(props.environmentLabel)}
                >
                  {props.environmentLabel}
                </div>
              </div>
            ) : null}
            <div dir={textDirection(description)}>{description}</div>
          </ThreadHoverCard>
        }
        render={
          <div
            role="button"
            tabIndex={0}
            data-sidebar-row={rowKey}
            data-testid="sidebar-orchestrator-row"
            aria-label={accessibility.label}
            aria-current={accessibility.current}
            aria-busy={props.isOpening || undefined}
            onMouseDown={handleMouseDown}
            onClick={() => onOpen(environmentId)}
            onKeyDown={handleKeyDown}
            className={cn(
              "group/sidebar-row relative flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-(--sidebar-row-content-inset) py-1.5 text-left text-sm text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              props.isActive
                ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                : "hover:bg-sidebar-row-hover",
            )}
          />
        }
      >
        <GitForkIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium" dir={textDirection(title)}>
            {title}
          </span>
          {leadSubtitle !== null ? (
            <span
              className={cn(
                "block truncate text-2xs",
                leadWorkers.needsUserCount > 0 ? "text-info" : "text-secondary-label",
              )}
            >
              {leadSubtitle}
            </span>
          ) : null}
        </span>
        {environmentSubtitle ? (
          <span className="inline-flex max-w-[40%] shrink-0 items-center gap-1 overflow-hidden text-xs text-secondary-label">
            <EnvironmentMachineIcon
              aria-hidden
              kind={props.environmentMachine}
              className="size-3 shrink-0"
            />
            <span className="truncate" dir={textDirection(environmentSubtitle)}>
              {environmentSubtitle}
            </span>
          </span>
        ) : null}
        {trailingStatus !== null || props.jumpLabel ? (
          <span
            className={cn(
              "ml-auto flex h-5 shrink-0 items-center justify-end text-xs tabular-nums text-secondary-label",
              props.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
            )}
          >
            {trailingStatus !== null ? <span>{trailingStatus}</span> : null}
            {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
          </span>
        ) : null}
      </ThreadHoverCardTrigger>
    </li>
  );
});

export const SidebarOrchestratorBlock = memo(function SidebarOrchestratorBlock(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly openingEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly threadsByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentThreadShell>;
  readonly showEnvironmentLabel: boolean;
  readonly showDivider: boolean;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly snoozeNow: string;
  readonly routeRowThreadKey: string | null;
  readonly jumpLabelByKey: ReadonlyMap<string, string> | null;
  readonly onOpen: (environmentId: EnvironmentId) => void;
}) {
  if (props.environmentIds.length === 0) {
    return null;
  }
  return (
    <ul role="presentation" className="flex flex-col gap-px">
      {props.environmentIds.map((environmentId) => {
        const rowKey = scopedThreadKey(
          scopeThreadRef(environmentId, projectOrchestratorThreadId(environmentId)),
        );
        return (
          <SidebarOrchestratorRow
            key={environmentId}
            environmentId={environmentId}
            environmentLabel={props.environmentLabelById.get(environmentId) ?? null}
            environmentMachine={props.environmentMachineById.get(environmentId) ?? "server"}
            showEnvironmentLabel={props.showEnvironmentLabel}
            thread={props.threadsByEnvironmentId.get(environmentId) ?? null}
            snoozeNow={props.snoozeNow}
            isActive={props.routeRowThreadKey === rowKey}
            isOpening={props.openingEnvironmentIds.includes(environmentId)}
            jumpLabel={props.jumpLabelByKey?.get(rowKey) ?? null}
            onOpen={props.onOpen}
          />
        );
      })}
      {props.showDivider ? (
        <li
          aria-hidden
          data-testid="sidebar-orchestrator-divider"
          className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60"
        />
      ) : null}
    </ul>
  );
});
