import {
  leadWorkerFreshnessLabel,
  leadWorkerHealthLabel,
  leadWorkerPendingLabel,
  type LeadWorkerGroupBucket,
  type LeadWorkerHealth,
  type LeadWorkerRow,
  type LeadWorkersProjection,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { LeadSupervisionMenuItem } from "@t3tools/client-runtime/state/lead-supervision-commands";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, GitForkIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { textDirection } from "~/textDirection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

function healthDotClass(health: LeadWorkerHealth): string {
  switch (health) {
    case "needs-user":
      return "bg-info";
    case "working":
      return "bg-foreground/70";
    case "waiting":
      return "bg-warning";
    case "failed":
      return "bg-destructive";
    case "done":
      return "bg-success-foreground";
    case "stopped":
      return "bg-muted-foreground/50";
  }
}

/** What the viewed lead may do to a row, and how to do it. */
export interface WorkerRowAction {
  readonly find: (row: LeadWorkerRow) => LeadSupervisionMenuItem | null;
  readonly run: (action: LeadSupervisionMenuItem) => void;
}

function LinkedWorkerOpenButton(props: {
  readonly parentThreadRef: ScopedThreadRef;
  readonly remoteChild: NonNullable<LeadWorkerRow["remoteChild"]>;
  readonly title: string;
}) {
  const gt = useGT();
  const opener = useLinkedThreadOpener(props.parentThreadRef, props.remoteChild, props.title);
  if (opener === null) return null;
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label={gt`Open ${{ title: props.title }}`}
      onClick={() => opener.open("primary")}
    >
      <ArrowUpRightIcon aria-hidden className="size-3.5" />
    </Button>
  );
}

function WorkerRowItem(props: {
  readonly row: LeadWorkerRow;
  readonly parentThreadRef?: ScopedThreadRef | undefined;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly projectNames: ReadonlyMap<string, string>;
  readonly showHostPill: boolean;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
  readonly rowAction?: WorkerRowAction | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { row } = props;
  const action = props.rowAction?.find(row) ?? null;
  const hostLabel =
    props.showHostPill && row.ref !== null
      ? (props.environmentLabels.get(row.ref.environmentId) ?? null)
      : null;
  const projectLabel =
    row.ref !== null && row.projectId !== null
      ? (props.projectNames.get(`${row.ref.environmentId}:${row.projectId}`) ?? null)
      : null;
  const freshnessLabel = leadWorkerFreshnessLabel(row.freshness, m);
  const healthLabel = leadWorkerHealthLabel(row.health, m);
  const pendingLabel = leadWorkerPendingLabel(row.pendingCount, m);
  const indentRem = Math.min(row.depth, 4) * 0.875;

  return (
    <li
      data-testid="orchestrator-worker-row"
      data-worker-health={row.health}
      style={indentRem > 0 ? { paddingLeft: `${indentRem}rem` } : undefined}
      className="list-none"
    >
      <div className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/50">
        {row.depth > 0 ? <span aria-hidden className="h-4 w-px shrink-0 bg-border/70" /> : null}
        <span
          aria-hidden
          className={cn("size-2 shrink-0 rounded-full", healthDotClass(row.health))}
        />
        {row.leadBinding !== null ? (
          <GitForkIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              dir={textDirection(row.title)}
              className="min-w-0 truncate font-medium text-foreground"
            >
              {row.title}
            </span>
            <span className="shrink-0 text-2xs text-muted-foreground">{healthLabel}</span>
            {pendingLabel !== null ? <Badge variant="outline">{pendingLabel}</Badge> : null}
            {freshnessLabel !== null ? <Badge variant="outline">{freshnessLabel}</Badge> : null}
          </div>
          {hostLabel !== null || projectLabel !== null || row.modelLabel !== null ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {hostLabel !== null ? <Badge variant="outline">{hostLabel}</Badge> : null}
              {projectLabel !== null ? <Badge variant="outline">{projectLabel}</Badge> : null}
              {row.modelLabel !== null ? <Badge variant="outline">{row.modelLabel}</Badge> : null}
            </div>
          ) : null}
        </div>
        {action !== null ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={action.disabled}
            title={action.detail}
            onClick={() => props.rowAction?.run(action)}
          >
            {action.label}
          </Button>
        ) : null}
        {row.remoteChild !== null && props.parentThreadRef !== undefined ? (
          <LinkedWorkerOpenButton
            parentThreadRef={props.parentThreadRef}
            remoteChild={row.remoteChild}
            title={row.title}
          />
        ) : row.ref !== null && props.onOpenThread !== undefined ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open ${{ title: row.title }}`}
            onClick={() => props.onOpenThread?.(row.ref!.threadId, row.ref!.environmentId)}
          >
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function WorkerGroupSection(props: {
  readonly bucket: LeadWorkerGroupBucket;
  readonly parentThreadRef?: ScopedThreadRef | undefined;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly projectNames: ReadonlyMap<string, string>;
  readonly showHostPill: boolean;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
  readonly rowAction?: WorkerRowAction | undefined;
}) {
  const { bucket } = props;
  return (
    <section
      data-testid={`orchestrator-worker-group-${bucket.health}`}
      className="flex min-w-0 flex-col gap-1"
    >
      <header className="flex items-center justify-between px-2 pt-1 text-2xs font-medium text-muted-foreground">
        <span>{bucket.label}</span>
        <span className="tabular-nums">{bucket.rows.length}</span>
      </header>
      <ul className="flex min-w-0 flex-col gap-0.5">
        {bucket.rows.map((row) => (
          <WorkerRowItem
            key={row.key}
            row={row}
            parentThreadRef={props.parentThreadRef}
            environmentLabels={props.environmentLabels}
            projectNames={props.projectNames}
            showHostPill={props.showHostPill}
            onOpenThread={props.onOpenThread}
            rowAction={props.rowAction}
          />
        ))}
      </ul>
    </section>
  );
}

export function OrchestratorWorkers(props: {
  readonly projection: LeadWorkersProjection;
  readonly parentThreadRef?: ScopedThreadRef | undefined;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly name: string;
  }>;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
  readonly rowAction?: WorkerRowAction | undefined;
}) {
  const { projection } = props;
  if (projection.groups.length === 0) {
    return (
      <p className="px-2 py-3 text-xs text-muted-foreground">
        <T>No supervised workers yet.</T>
      </p>
    );
  }

  const projectNames = new Map<string, string>();
  for (const project of props.projects) {
    projectNames.set(`${project.environmentId}:${project.id}`, project.name);
  }
  const showHostPill = props.environmentLabels.size > 1;

  return (
    <div data-testid="orchestrator-workers" className="flex min-w-0 flex-col gap-2">
      {projection.groups.map((bucket) => (
        <WorkerGroupSection
          key={bucket.health}
          bucket={bucket}
          parentThreadRef={props.parentThreadRef}
          environmentLabels={props.environmentLabels}
          projectNames={projectNames}
          showHostPill={showHostPill}
          onOpenThread={props.onOpenThread}
          rowAction={props.rowAction}
        />
      ))}
    </div>
  );
}
