import type {
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  leadRefKey,
  type LeadBinding,
  type LeadRef,
  type LeadSupervisionSnapshot,
  type SupervisionEdge,
  type SupervisionOwnership,
} from "@t3tools/contracts/leadSupervision";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { formatModelSlugName } from "@t3tools/shared/model";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  homeWidgetIdFromToolItem,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { secretRequestDisplay, type SecretRequestItem } from "../secretRequest.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { isProjectOrchestratorThread, projectOrchestratorTitle } from "./projectOrchestration.ts";
import {
  findActiveLeadBindingForThread,
  findSupervisorEdgeForThread,
  latestBindingsByLeadKey,
  linkEachOther,
  verifiedLeadMirrors,
  type LeadMirrorLinks,
  type LeadSupervisionFreshness,
} from "./leadSupervision.ts";
import type { EnvironmentThreadShell, ThreadStructureVisibleTurnItem } from "./models.ts";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "./threadRequests.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

export const LEAD_WORKER_HEALTH_GROUPS = [
  "needs-user",
  "working",
  "waiting",
  "failed",
  "done",
  "stopped",
] as const;

export type LeadWorkerHealth = (typeof LEAD_WORKER_HEALTH_GROUPS)[number];
export type LeadWorkerFreshness = LeadSupervisionFreshness;

const HEALTH_RANK: Readonly<Record<LeadWorkerHealth, number>> = {
  "needs-user": 0,
  working: 1,
  waiting: 2,
  failed: 3,
  done: 4,
  stopped: 5,
};

function leadWorkerHealthRank(health: LeadWorkerHealth): number {
  return HEALTH_RANK[health];
}

export function leadWorkerHealthLabel(health: LeadWorkerHealth, resolve: M = mSource): string {
  switch (health) {
    case "needs-user":
      return resolve(msg("Needs input"));
    case "working":
      return resolve(msg("Working"));
    case "waiting":
      return resolve(msg("Waiting"));
    case "failed":
      return resolve(msg("Failed"));
    case "done":
      return resolve(msg("Done"));
    case "stopped":
      return resolve(msg("Stopped"));
  }
}

export function leadWorkerFreshnessLabel(
  freshness: LeadWorkerFreshness,
  resolve: M = mSource,
): string | null {
  switch (freshness) {
    case "current":
      return null;
    case "stale":
      return resolve(msg("Stale"));
    case "unavailable":
      return resolve(msg("Offline"));
  }
}

/** A worker's health, with how fresh that reading is when it is not current. */
export function leadWorkerStatusLabel(
  row: Pick<LeadWorkerRow, "health" | "freshness">,
  resolve: M = mSource,
): string {
  const health = leadWorkerHealthLabel(row.health, resolve);
  const freshness = leadWorkerFreshnessLabel(row.freshness, resolve);
  return freshness === null ? health : `${health} · ${freshness}`;
}

export function leadWorkerPendingLabel(count: number, resolve: M = mSource): string | null {
  if (count <= 0) return null;
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} request`,
        other: part`${{ count }} requests`,
      },
    )}`,
  );
}

/** What a compact worker row says under its title, in the order every client shows it. */
export function leadWorkerRowDetails(
  row: Pick<LeadWorkerRow, "health" | "freshness" | "pendingCount" | "modelLabel">,
  labels: { readonly host: string | null; readonly project: string | null },
  resolve: M = mSource,
): ReadonlyArray<string> {
  return [
    leadWorkerHealthLabel(row.health, resolve),
    leadWorkerPendingLabel(row.pendingCount, resolve),
    labels.host,
    labels.project,
    row.modelLabel,
    leadWorkerFreshnessLabel(row.freshness, resolve),
  ].filter((detail): detail is string => detail !== null && detail !== "");
}

export interface LeadWorkerRow {
  readonly key: string;
  readonly ref: ScopedThreadRef | null;
  readonly projectId: ProjectId | null;
  readonly title: string;
  readonly parentLead: LeadRef | null;
  readonly leadBinding: LeadBinding | null;
  readonly ownership: SupervisionOwnership | "native";
  readonly depth: number;
  readonly health: LeadWorkerHealth;
  readonly treeHealth: LeadWorkerHealth;
  readonly freshness: LeadWorkerFreshness;
  readonly pendingCount: number;
  readonly shell: EnvironmentThreadShell | null;
  readonly nativeRow: ThreadSubagentOverviewRow | null;
  readonly remoteChild: NonNullable<OrchestrationV2Subagent["remoteChild"]> | null;
  readonly modelLabel: string | null;
  readonly sortTimeMs: number;
}

export interface LeadWorkerGroupBucket {
  readonly health: LeadWorkerHealth;
  readonly label: string;
  readonly rows: ReadonlyArray<LeadWorkerRow>;
  readonly topLevelCount: number;
}

export interface LeadWorkersProjection {
  readonly leadBinding: LeadBinding | null;
  readonly rows: ReadonlyArray<LeadWorkerRow>;
  readonly groups: ReadonlyArray<LeadWorkerGroupBucket>;
  readonly counts: Readonly<Record<LeadWorkerHealth, number>>;
  readonly totalCount: number;
  readonly needsUserCount: number;
  readonly activeCount: number;
  readonly hasSupervisedEdges: boolean;
}

function isActionableRuntimeRequestKind(kind: string | undefined): boolean {
  return kind !== undefined && kind !== "auth_refresh" && kind !== "dynamic_tool_call";
}

function shellHasPendingAttention(shell: EnvironmentThreadShell | null | undefined): boolean {
  if (shell == null) return false;
  return (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.pendingSubagentRequest != null ||
    isActionableRuntimeRequestKind(shell.source.pendingRuntimeRequest?.kind)
  );
}

/**
 * Classifies one worker's health from its live state and pending request count.
 * Disconnection affects `freshness`, never turning unknown or interrupted-sync work into `done`.
 */
export function classifyLeadWorkerHealth(input: {
  readonly shell: EnvironmentThreadShell | null;
  readonly nativeRow: ThreadSubagentOverviewRow | null;
  readonly pendingCount: number;
  readonly freshness: LeadWorkerFreshness;
}): LeadWorkerHealth {
  if (input.pendingCount > 0 || shellHasPendingAttention(input.shell)) {
    return "needs-user";
  }

  const rawStatus =
    input.shell?.source.activityRunStatus ??
    input.shell?.runtime?.status ??
    input.shell?.source.status ??
    input.nativeRow?.status ??
    null;

  if (rawStatus === null) {
    // Disconnected / unloaded shell is freshness ("unavailable"), never completion.
    return "waiting";
  }

  if (rawStatus === "failed") return "failed";
  if (rawStatus === "cancelled" || rawStatus === "interrupted" || rawStatus === "rolled_back") {
    return "stopped";
  }
  if (
    rawStatus === "waiting" ||
    rawStatus === "queued" ||
    rawStatus === "pending" ||
    input.shell?.blockedOnThreadWait === true
  ) {
    return "waiting";
  }
  if (
    rawStatus === "running" ||
    rawStatus === "starting" ||
    rawStatus === "preparing" ||
    input.shell?.remoteWorking === true
  ) {
    return "working";
  }
  if (input.shell !== null && backgroundWorkHoldsCompletion(input.shell.pendingBackgroundTasks)) {
    return "waiting";
  }
  return "done";
}

function parseTimestampMs(value: string | DateTime.Utc | null | undefined): number {
  if (value == null) return 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return DateTime.toEpochMillis(value);
}

function rowModelLabel(
  shell: EnvironmentThreadShell | null,
  nativeRow: ThreadSubagentOverviewRow | null,
): string | null {
  const slug =
    shell?.modelSelection.model ??
    nativeRow?.subagent?.model ??
    nativeRow?.childShell?.modelSelection.model ??
    null;
  return slug ? formatModelSlugName(slug) : null;
}

function nativeRowScopedRef(
  row: ThreadSubagentOverviewRow,
  environmentId: EnvironmentId,
): ScopedThreadRef | null {
  if (row.childThreadId !== null) {
    return { environmentId, threadId: row.childThreadId };
  }
  const remote = row.subagent?.remoteChild;
  if (remote !== undefined) {
    return { environmentId: remote.environmentId, threadId: remote.threadId };
  }
  return null;
}

function emptyCounts(): Record<LeadWorkerHealth, number> {
  return {
    "needs-user": 0,
    working: 0,
    waiting: 0,
    failed: 0,
    done: 0,
    stopped: 0,
  };
}

interface MutableWorkerTreeNode {
  row: LeadWorkerRow;
  children: MutableWorkerTreeNode[];
}

function finalizeTreeHealth(node: MutableWorkerTreeNode): LeadWorkerHealth {
  let best = node.row.health;
  for (const child of node.children) {
    const childHealth = finalizeTreeHealth(child);
    if (leadWorkerHealthRank(childHealth) < leadWorkerHealthRank(best)) {
      best = childHealth;
    }
  }
  node.children.sort(compareWorkerTreeNodes);
  if (best !== node.row.treeHealth) {
    node.row = { ...node.row, treeHealth: best };
  }
  return best;
}

function compareWorkerTreeNodes(left: MutableWorkerTreeNode, right: MutableWorkerTreeNode): number {
  const rankDelta =
    leadWorkerHealthRank(left.row.treeHealth) - leadWorkerHealthRank(right.row.treeHealth);
  if (rankDelta !== 0) return rankDelta;
  if (left.row.sortTimeMs !== right.row.sortTimeMs) {
    return right.row.sortTimeMs - left.row.sortTimeMs;
  }
  return left.row.key < right.row.key ? -1 : left.row.key > right.row.key ? 1 : 0;
}

function flattenWorkerTree(node: MutableWorkerTreeNode, target: LeadWorkerRow[]): void {
  target.push(node.row);
  for (const child of node.children) {
    flattenWorkerTree(child, target);
  }
}

function resolveFreshnessForEnvironment(
  environmentId: EnvironmentId | null,
  freshnessByEnvironment: ReadonlyMap<EnvironmentId, LeadWorkerFreshness> | undefined,
  shell: EnvironmentThreadShell | null,
): LeadWorkerFreshness {
  if (environmentId !== null) {
    const mapped = freshnessByEnvironment?.get(environmentId);
    if (mapped !== undefined) return mapped;
  }
  if (shell !== null) {
    const phase = shell.connectionPhase;
    if (phase === undefined || phase === "connected") return "current";
    if (phase === "connecting" || phase === "reconnecting") return "stale";
    return "unavailable";
  }
  return "unavailable";
}

function resolvePendingCount(
  scopedKey: string | null,
  shell: EnvironmentThreadShell | null,
  pendingCountByThreadKey: ReadonlyMap<string, number> | undefined,
): number {
  if (scopedKey === null) return 0;
  if (pendingCountByThreadKey?.has(scopedKey)) {
    return pendingCountByThreadKey.get(scopedKey)!;
  }
  return shellHasPendingAttention(shell) ? 1 : 0;
}

export interface DeriveLeadWorkersProjectionInput {
  readonly currentRef: ScopedThreadRef;
  readonly snapshot: LeadSupervisionSnapshot;
  readonly shellsByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly nativeRows?: ReadonlyArray<ThreadSubagentOverviewRow> | undefined;
  readonly includeNativeRows?: boolean | undefined;
  readonly freshnessByEnvironment?: ReadonlyMap<EnvironmentId, LeadWorkerFreshness> | undefined;
  readonly pendingCountByThreadKey?: ReadonlyMap<string, number> | undefined;
  readonly hiddenThreadKeys?: ReadonlySet<string> | undefined;
  /** Which environments vouch for which mirrors. Without it no mirror's workers are listed. */
  readonly mirrorLinks?: LeadMirrorLinks | undefined;
  readonly resolve?: M | undefined;
}

/**
 * Projects supervised logical relationships (`PM -> Lead -> Lead -> Worker`) joined with
 * authorized physical thread shells and native subagents, deduplicating before counting.
 */
export function deriveLeadWorkersProjection(
  input: DeriveLeadWorkersProjectionInput,
): LeadWorkersProjection {
  const resolve = input.resolve ?? mSource;
  const leadBinding = findActiveLeadBindingForThread(input.snapshot, input.currentRef);
  const walk =
    leadBinding === null
      ? null
      : createSupervisedWalk({
          snapshot: input.snapshot,
          root: leadBinding,
          mirrorLinks: input.mirrorLinks,
          hiddenThreadKeys: input.hiddenThreadKeys,
          holdEdgesAwaitingRevalidation: false,
        });

  const nativeRows = input.nativeRows ?? [];
  const nativeRowByScopedKey = new Map<string, ThreadSubagentOverviewRow>();
  for (const nativeRow of nativeRows) {
    const ref = nativeRowScopedRef(nativeRow, input.currentRef.environmentId);
    if (ref !== null) {
      const key = threadKey(ref);
      if (!nativeRowByScopedKey.has(key)) {
        nativeRowByScopedKey.set(key, nativeRow);
      }
    }
  }

  const excludeNative = input.includeNativeRows === false;
  // Shared with the walk, so a native row never repeats a thread a supervised row already took.
  const consumedThreadKeys = walk?.seenThreadKeys ?? new Set<string>([threadKey(input.currentRef)]);
  const supervisedNodeByThreadKey = new Map<string, MutableWorkerTreeNode>();
  let hasSupervisedEdges = false;

  const buildSupervisedChildren = (
    supervisedWalk: SupervisedWalk,
    parent: SupervisedChild | null,
    depth: number,
  ): MutableWorkerTreeNode[] => {
    const nodes: MutableWorkerTreeNode[] = [];
    for (const child of supervisedWalk.childrenOf(parent)) {
      const { edge, ref } = child;
      const scopedKey = ref === null ? null : threadKey(ref);
      if (excludeNative && scopedKey !== null && nativeRowByScopedKey.has(scopedKey)) {
        // The native row stands for the thread; what the lead supervises moves up a level.
        if (child.lead !== null) {
          nodes.push(...buildSupervisedChildren(supervisedWalk, child, depth));
        }
        continue;
      }
      hasSupervisedEdges = true;
      const shell = scopedKey === null ? null : (input.shellsByKey.get(scopedKey) ?? null);
      const nativeRow = scopedKey === null ? null : (nativeRowByScopedKey.get(scopedKey) ?? null);
      const freshness = resolveFreshnessForEnvironment(
        ref?.environmentId ?? child.lead?.ref.homeEnvironmentId ?? null,
        input.freshnessByEnvironment,
        shell,
      );
      const pendingCount = resolvePendingCount(scopedKey, shell, input.pendingCountByThreadKey);
      const health = classifyLeadWorkerHealth({ shell, nativeRow, pendingCount, freshness });
      const node: MutableWorkerTreeNode = {
        row: {
          key:
            edge.child.kind === "worker"
              ? `worker:${scopedKey}`
              : `lead:${leadRefKey(edge.child.lead)}`,
          ref,
          projectId:
            shell?.projectId ??
            (edge.child.kind === "worker"
              ? edge.child.projectId
              : (child.lead?.binding?.target.projectId ?? null)),
          title:
            shell?.title ??
            nativeRow?.subagent?.title ??
            (edge.child.kind === "worker" ? edge.child.threadId : edge.child.lead.leadId),
          parentLead: child.parentLead,
          leadBinding: child.lead?.binding ?? null,
          ownership: edge.ownership,
          depth,
          health,
          treeHealth: health,
          freshness,
          pendingCount,
          shell,
          nativeRow,
          remoteChild: nativeRow?.subagent?.remoteChild ?? null,
          modelLabel: rowModelLabel(shell, nativeRow),
          sortTimeMs: Math.max(
            parseTimestampMs(shell?.updatedAt),
            parseTimestampMs(edge.changedAt),
            nativeRow?.sortTimeMs ?? 0,
          ),
        },
        children:
          child.lead === null ? [] : buildSupervisedChildren(supervisedWalk, child, depth + 1),
      };
      if (scopedKey !== null) supervisedNodeByThreadKey.set(scopedKey, node);
      nodes.push(node);
    }
    return nodes;
  };

  const topLevelNodes: MutableWorkerTreeNode[] =
    walk === null ? [] : buildSupervisedChildren(walk, null, 0);

  // Add remaining native subagent rows not already deduplicated into supervised edges.
  // Track each stack entry's original native depth so skipped supervised nodes still act as
  // parents for their native descendants instead of grafting descendants onto a prior sibling.
  const nativeStack: Array<{ readonly nativeDepth: number; readonly node: MutableWorkerTreeNode }> =
    [];
  const remainingNativeRows = excludeNative ? [] : nativeRows;
  for (const nativeRow of remainingNativeRows) {
    while (
      nativeStack.length > 0 &&
      nativeStack[nativeStack.length - 1]!.nativeDepth >= nativeRow.depth
    ) {
      nativeStack.pop();
    }

    const ref = nativeRowScopedRef(nativeRow, input.currentRef.environmentId);
    const scopedKey = ref === null ? null : threadKey(ref);
    if (scopedKey !== null && input.hiddenThreadKeys?.has(scopedKey) === true) {
      continue;
    }
    if (scopedKey !== null && consumedThreadKeys.has(scopedKey)) {
      const existingSupervised = supervisedNodeByThreadKey.get(scopedKey);
      if (existingSupervised !== undefined) {
        nativeStack.push({ nativeDepth: nativeRow.depth, node: existingSupervised });
      }
      continue;
    }
    if (scopedKey !== null) consumedThreadKeys.add(scopedKey);

    const shell = scopedKey === null ? null : (input.shellsByKey.get(scopedKey) ?? null);
    const freshness = resolveFreshnessForEnvironment(
      ref?.environmentId ?? input.currentRef.environmentId,
      input.freshnessByEnvironment,
      shell,
    );
    const pendingCount = resolvePendingCount(scopedKey, shell, input.pendingCountByThreadKey);
    const health = classifyLeadWorkerHealth({ shell, nativeRow, pendingCount, freshness });
    const title =
      shell?.title ??
      nativeRow.childShell?.title ??
      nativeRow.subagent?.title ??
      nativeRow.childThreadId ??
      nativeRow.key;

    const parent = nativeStack[nativeStack.length - 1]?.node;
    const effectiveDepth = parent === undefined ? 0 : parent.row.depth + 1;
    const node: MutableWorkerTreeNode = {
      row: {
        key: `native:${nativeRow.key}`,
        ref,
        projectId: shell?.projectId ?? nativeRow.childShell?.projectId ?? null,
        title,
        parentLead: null,
        leadBinding: null,
        ownership: "native",
        depth: effectiveDepth,
        health,
        treeHealth: health,
        freshness,
        pendingCount,
        shell,
        nativeRow,
        remoteChild: nativeRow.subagent?.remoteChild ?? null,
        modelLabel: rowModelLabel(shell, nativeRow),
        sortTimeMs: nativeRow.sortTimeMs,
      },
      children: [],
    };
    if (parent === undefined) {
      topLevelNodes.push(node);
    } else {
      parent.children.push(node);
    }
    nativeStack.push({ nativeDepth: nativeRow.depth, node });
  }

  for (const node of topLevelNodes) {
    finalizeTreeHealth(node);
  }
  topLevelNodes.sort(compareWorkerTreeNodes);

  const groupedTrees = new Map<LeadWorkerHealth, MutableWorkerTreeNode[]>();
  for (const health of LEAD_WORKER_HEALTH_GROUPS) {
    groupedTrees.set(health, []);
  }
  for (const node of topLevelNodes) {
    groupedTrees.get(node.row.treeHealth)!.push(node);
  }

  const counts = emptyCounts();
  const allRows: LeadWorkerRow[] = [];
  const groups: LeadWorkerGroupBucket[] = [];

  for (const health of LEAD_WORKER_HEALTH_GROUPS) {
    const trees = groupedTrees.get(health)!;
    if (trees.length === 0) continue;
    const groupRows: LeadWorkerRow[] = [];
    for (const tree of trees) {
      flattenWorkerTree(tree, groupRows);
    }
    for (const row of groupRows) {
      counts[row.health] += 1;
      allRows.push(row);
    }
    groups.push({
      health,
      label: leadWorkerHealthLabel(health, resolve),
      rows: groupRows,
      topLevelCount: trees.length,
    });
  }

  return {
    leadBinding,
    rows: allRows,
    groups,
    counts,
    totalCount: allRows.length,
    needsUserCount: counts["needs-user"],
    activeCount: counts["needs-user"] + counts.working + counts.waiting,
    hasSupervisedEdges,
  };
}

/**
 * A binding to a thread on another environment is a mirror. It parents what its home supervises
 * and is never a supervised lead itself: its home's word would put any thread under the lead.
 */
function isMirrorBinding(binding: LeadBinding | null | undefined): boolean {
  return binding != null && binding.lead.homeEnvironmentId !== binding.target.environmentId;
}

/** One thread or lead a walked lead supervises. */
interface SupervisedChild {
  readonly edge: SupervisionEdge;
  /** The lead the edge hangs under: the walked lead, or a verified mirror of it. */
  readonly parentLead: LeadRef;
  /** Set for a child lead. Its binding is null while no thread is bound. */
  readonly lead: { readonly ref: LeadRef; readonly binding: LeadBinding | null } | null;
  /** Null only for a child lead with no thread bound. */
  readonly ref: ScopedThreadRef | null;
  /** Reached through a mirror, so it rests on another environment's word and on its links. */
  readonly underMirror: boolean;
}

interface SupervisedWalk {
  /** The root's own thread and every thread handed out so far. */
  readonly seenThreadKeys: Set<string>;
  /** What `parent` supervises, or the root lead for null. Ask once per lead, depth first. */
  readonly childrenOf: (parent: SupervisedChild | null) => Generator<SupervisedChild>;
}

/**
 * The one walk down a lead's supervision graph, shared by the worker list and the pending cards
 * so neither shows what the other leaves out. A lead brings what its verified mirrors supervise;
 * a child lead counts only when its own environment bound its thread; a hidden thread goes with
 * all under it. The root's thread is seen from the start and no lead or thread comes twice.
 */
function createSupervisedWalk(input: {
  readonly snapshot: LeadSupervisionSnapshot;
  readonly root: LeadBinding;
  readonly mirrorLinks: LeadMirrorLinks | undefined;
  readonly hiddenThreadKeys: ReadonlySet<string> | undefined;
  /**
   * Leaves out an edge under a mirror that awaits revalidation, for what the user can act on:
   * the server holds that edge's deliveries until its link is confirmed again.
   */
  readonly holdEdgesAwaitingRevalidation: boolean;
}): SupervisedWalk {
  const mirrorsOf = verifiedLeadMirrors(input.snapshot, input.mirrorLinks);
  const activeBindingByLeadKey = new Map<string, LeadBinding>();
  for (const [key, binding] of latestBindingsByLeadKey(input.snapshot)) {
    if (binding.state === "active") activeBindingByLeadKey.set(key, binding);
  }
  const edgesByParentLeadKey = new Map<string, SupervisionEdge[]>();
  for (const edge of input.snapshot.edges) {
    if (edge.parent === null) continue;
    const key = leadRefKey(edge.parent);
    const list = edgesByParentLeadKey.get(key);
    if (list) list.push(edge);
    else edgesByParentLeadKey.set(key, [edge]);
  }
  // Trust does not chain. A mirror deeper down counts only from a home the root's own
  // environment also links both ways, however many verified links lead there.
  const rootEnvironmentId = input.root.target.environmentId;
  const rootLinks = (environmentId: EnvironmentId): boolean =>
    environmentId === rootEnvironmentId ||
    linkEachOther(input.mirrorLinks, rootEnvironmentId, environmentId);
  const visitedLeadKeys = new Set<string>();
  const seenThreadKeys = new Set<string>([threadKey(input.root.target)]);
  // Takes the thread for this walk, unless it is hidden or already taken.
  const takeThread = (ref: ScopedThreadRef): boolean => {
    const key = threadKey(ref);
    if (input.hiddenThreadKeys?.has(key) === true || seenThreadKeys.has(key)) return false;
    seenThreadKeys.add(key);
    return true;
  };

  function* edgesUnder(parentLead: LeadRef, underMirror: boolean): Generator<SupervisedChild> {
    const parentKey = leadRefKey(parentLead);
    if (visitedLeadKeys.has(parentKey)) return;
    visitedLeadKeys.add(parentKey);
    for (const edge of edgesByParentLeadKey.get(parentKey) ?? []) {
      if (input.holdEdgesAwaitingRevalidation && underMirror && edge.revalidationPending === true) {
        continue;
      }
      if (edge.child.kind === "worker") {
        const ref = { environmentId: edge.child.environmentId, threadId: edge.child.threadId };
        if (takeThread(ref)) yield { edge, parentLead, lead: null, ref, underMirror };
        continue;
      }
      const childKey = leadRefKey(edge.child.lead);
      if (visitedLeadKeys.has(childKey)) continue;
      const binding = activeBindingByLeadKey.get(childKey) ?? null;
      if (isMirrorBinding(binding)) continue;
      const ref =
        binding === null
          ? null
          : { environmentId: binding.target.environmentId, threadId: binding.target.threadId };
      if (ref !== null && !takeThread(ref)) continue;
      yield { edge, parentLead, lead: { ref: edge.child.lead, binding }, ref, underMirror };
    }
  }

  return {
    seenThreadKeys,
    *childrenOf(parent) {
      const lead = parent === null ? input.root.lead : parent.lead?.ref;
      if (lead === undefined) return;
      const binding = parent === null ? input.root : (parent.lead?.binding ?? null);
      const underMirror = parent?.underMirror === true;
      yield* edgesUnder(lead, underMirror);
      if (binding === null) return;
      for (const mirror of mirrorsOf(binding)) {
        if (rootLinks(mirror.lead.homeEnvironmentId)) yield* edgesUnder(mirror.lead, true);
      }
    },
  };
}

/**
 * Every thread under `root` whose requests the user can answer from the lead, from the same walk
 * the worker list takes.
 */
function collectSupervisedDescendantThreadRefs(
  snapshot: LeadSupervisionSnapshot,
  root: LeadBinding,
  mirrorLinks: LeadMirrorLinks | undefined,
  hiddenThreadKeys: ReadonlySet<string> | undefined,
): ReadonlyArray<ScopedThreadRef> {
  const walk = createSupervisedWalk({
    snapshot,
    root,
    mirrorLinks,
    hiddenThreadKeys,
    holdEdgesAwaitingRevalidation: true,
  });
  const refs: ScopedThreadRef[] = [];
  const collect = (parent: SupervisedChild | null): void => {
    for (const child of walk.childrenOf(parent)) {
      if (child.ref !== null) refs.push(child.ref);
      if (child.lead !== null) collect(child);
    }
  };
  collect(null);
  return refs;
}

export interface LeadConversationSelection<
  Row extends ThreadStructureVisibleTurnItem = ThreadStructureVisibleTurnItem,
> {
  readonly items: ReadonlyArray<Row>;
  readonly hiddenCount: number;
  readonly active: boolean;
}

const quietConversationCache = new WeakMap<
  ReadonlyArray<ThreadStructureVisibleTurnItem>,
  Map<string, LeadConversationSelection<ThreadStructureVisibleTurnItem>>
>();

function itemTimestampMs(item: ThreadStructureVisibleTurnItem["item"]): number | null {
  const stamp = item.startedAt ?? item.completedAt ?? ("updatedAt" in item ? item.updatedAt : null);
  return stamp === null ? null : DateTime.toEpochMillis(stamp);
}

function isHumanUserMessage(
  item: Extract<ThreadStructureVisibleTurnItem["item"], { readonly type: "user_message" }>,
): boolean {
  return (
    item.createdBy === "user" &&
    item.senderThreadId === undefined &&
    item.linkedSender === undefined &&
    item.idleCompaction === undefined
  );
}

function shouldKeepPostBoundLeadItem(
  row: ThreadStructureVisibleTurnItem,
  index: number,
  lastAssistantIndexByRun: ReadonlyMap<string, number>,
): boolean {
  const { item } = row;
  switch (item.type) {
    case "user_message":
      return isHumanUserMessage(item);
    case "assistant_message": {
      if (item.streaming) return true;
      if (item.phase === "final_answer") return true;
      if (item.runId === null) return true;
      return lastAssistantIndexByRun.get(item.runId) === index && item.phase !== "commentary";
    }
    case "dynamic_tool":
      return (
        (item.status === "completed" &&
          (sentMessageFromToolItem(item) !== undefined ||
            htmlRenderFromToolItem(item) !== undefined ||
            homeWidgetIdFromToolItem(item) !== undefined)) ||
        mcpAppFromToolItem(item) !== undefined
      );
    case "notification":
      return (
        item.outcome === "failed" ||
        item.outcome === "cancelled" ||
        item.status === "failed" ||
        item.status === "cancelled" ||
        item.status === "interrupted"
      );
    case "error":
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "approval_request":
    case "user_input_request":
    case "secret_request":
    case "link_request":
    case "handoff_request":
    case "feedback_request":
    case "proposed_plan":
    case "handoff":
      return true;
    case "system_notice":
      return (
        item.mcpSignIn !== undefined ||
        item.level === "error" ||
        item.level === "warning" ||
        item.level === undefined
      );
    default:
      return false;
  }
}

/**
 * Projects a lead thread's visible turn items into a calm conversational stream from `boundAt`
 * onward, preserving pre-`boundAt` history, human messages, `send_to_user` messages, genuine
 * final assistant replies, failures, interruptions, actionable cards, and material handoffs.
 * `WeakMap`-cached on the input array reference for smooth scrolling.
 */
export function selectLeadConversation<
  Row extends ThreadStructureVisibleTurnItem = ThreadStructureVisibleTurnItem,
>(
  rows: ReadonlyArray<Row>,
  binding: LeadBinding | null,
  showRawActivity: boolean,
): LeadConversationSelection<Row> {
  if (binding === null || binding.state !== "active" || showRawActivity) {
    return { items: rows, hiddenCount: 0, active: false };
  }

  const cacheKey = `${leadRefKey(binding.lead)}:${binding.generation}:${binding.boundAt}`;
  let perArray = quietConversationCache.get(rows);
  const cached = perArray?.get(cacheKey);
  if (cached !== undefined) {
    return cached as LeadConversationSelection<Row>;
  }

  const boundAtMs = DateTime.toEpochMillis(DateTime.makeUnsafe(binding.boundAt));
  const lastAssistantIndexByRun = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) {
    const item = rows[index]!.item;
    if (item.type === "assistant_message" && item.runId !== null) {
      lastAssistantIndexByRun.set(item.runId, index);
    }
  }

  const kept: Row[] = [];
  let hiddenCount = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const timestampMs = itemTimestampMs(row.item);
    if (
      (timestampMs !== null && timestampMs < boundAtMs) ||
      shouldKeepPostBoundLeadItem(row, index, lastAssistantIndexByRun)
    ) {
      kept.push(row);
    } else {
      hiddenCount += 1;
    }
  }

  const result: LeadConversationSelection<Row> = {
    items: hiddenCount === 0 ? rows : kept,
    hiddenCount,
    active: true,
  };
  if (perArray === undefined) {
    perArray = new Map();
    quietConversationCache.set(rows, perArray);
  }
  perArray.set(cacheKey, result);
  return result;
}

export interface LeadStatusSummary {
  readonly label: string;
  readonly needsUser: boolean;
  readonly working: boolean;
  readonly failed: boolean;
  readonly counts: Readonly<Record<LeadWorkerHealth, number>>;
  readonly totalCount: number;
}

/**
 * Compact one-line status summary for an active lead thread and its sidebar/home row.
 * Designed for calm, non-repainting presentation with zero continuous animations.
 */
export function deriveLeadStatus(
  projection: Pick<
    LeadWorkersProjection,
    "counts" | "totalCount" | "hasSupervisedEdges" | "leadBinding"
  >,
  resolve: M = mSource,
): LeadStatusSummary | null {
  if (projection.leadBinding === null && !projection.hasSupervisedEdges) return null;
  if (projection.totalCount === 0) return null;

  const { counts } = projection;
  const parts: string[] = [];

  if (counts["needs-user"] > 0) {
    const count = counts["needs-user"];
    parts.push(
      resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} needs input`,
            other: part`${{ count }} need input`,
          },
        )}`,
      ),
    );
  }
  if (counts.working > 0) {
    const count = counts.working;
    parts.push(resolve(msg`${{ count }} working`));
  }
  if (counts.failed > 0 && parts.length < 2) {
    const count = counts.failed;
    parts.push(resolve(msg`${{ count }} failed`));
  }
  if (counts.waiting > 0 && parts.length < 2) {
    const count = counts.waiting;
    parts.push(resolve(msg`${{ count }} waiting`));
  }
  if (parts.length === 0) {
    if (counts.done > 0) {
      const count = counts.done;
      parts.push(resolve(msg`${{ count }} done`));
    } else if (counts.stopped > 0) {
      const count = counts.stopped;
      parts.push(resolve(msg`${{ count }} stopped`));
    }
  }

  if (parts.length === 0) return null;

  return {
    label: parts.join(" · "),
    needsUser: counts["needs-user"] > 0,
    working: counts.working > 0,
    failed: counts.failed > 0,
    counts,
    totalCount: projection.totalCount,
  };
}

export function deriveLeadRowSubtitle(
  projection: Pick<
    LeadWorkersProjection,
    "counts" | "totalCount" | "hasSupervisedEdges" | "leadBinding"
  >,
  resolve: M = mSource,
): string | null {
  return deriveLeadStatus(projection, resolve)?.label ?? null;
}

export const leadBreadcrumbsLabel = msg({
  context: "label before the chain of threads that supervise this one",
})`Supervised by`;

/** One thread above this one in the supervision chain. */
export interface LeadBreadcrumb {
  readonly key: string;
  readonly lead: LeadRef;
  /** Null while the lead has no thread bound. */
  readonly ref: ScopedThreadRef | null;
  /**
   * Whether this client has a way to open `ref`: the thread's environment is the viewed one,
   * one it has saved, or one the viewed environment links to. Otherwise the crumb only names
   * the supervisor.
   */
  readonly reachable: boolean;
  /** Null for an Orchestrator that kept its default name, which each client translates. */
  readonly title: string | null;
  /** Null when this client has no connection of its own to the thread's environment and reaches it only through a link, whose health it cannot see. */
  readonly freshness: LeadWorkerFreshness | null;
}

/** The thread a crumb opens, or null for one that only names its supervisor. */
export function leadBreadcrumbOpenRef(
  crumb: Pick<LeadBreadcrumb, "ref" | "reachable">,
): ScopedThreadRef | null {
  return crumb.reachable ? crumb.ref : null;
}

export function leadBreadcrumbTitle(crumb: LeadBreadcrumb, resolve: M = mSource): string {
  return crumb.title ?? resolve(projectOrchestratorTitle);
}

export function leadBreadcrumbFreshnessLabel(
  crumb: Pick<LeadBreadcrumb, "freshness">,
  resolve: M = mSource,
): string | null {
  return crumb.freshness === null ? null : leadWorkerFreshnessLabel(crumb.freshness, resolve);
}

const EMPTY_LEAD_BREADCRUMBS: ReadonlyArray<LeadBreadcrumb> = [];

export interface DeriveLeadBreadcrumbsInput {
  readonly currentRef: ScopedThreadRef;
  readonly snapshot: LeadSupervisionSnapshot;
  readonly shellForRef: (ref: ScopedThreadRef) => EnvironmentThreadShell | null;
  readonly freshnessForEnvironment?:
    | ((environmentId: EnvironmentId) => LeadWorkerFreshness | undefined)
    | undefined;
  readonly isThreadHidden?: ((ref: ScopedThreadRef) => boolean) | undefined;
  /** Read only when the walk reaches a mirror. */
  readonly mirrorLinks?: (() => LeadMirrorLinks | undefined) | undefined;
  /**
   * Whether this client can open a thread on another environment from the viewed one. Without
   * it only crumbs on the viewed thread's own environment open.
   */
  readonly isEnvironmentReachable?: ((environmentId: EnvironmentId) => boolean) | undefined;
}

/**
 * The threads that supervise `currentRef`, outermost first (`PM -> Lead`), ending at its direct
 * parent. Above a mirror the walk takes nothing from the mirror's home, which cannot say what
 * supervises another environment's thread: it goes on only through the lead that thread's own
 * environment bound, and only while that environment and the mirror's home link to each other.
 */
export function deriveLeadBreadcrumbs(
  input: DeriveLeadBreadcrumbsInput,
): ReadonlyArray<LeadBreadcrumb> {
  const startEdge = findSupervisorEdgeForThread(input.snapshot, input.currentRef);
  if (startEdge === null) return EMPTY_LEAD_BREADCRUMBS;

  const edgeByChildLeadKey = new Map<string, SupervisionEdge>();
  for (const edge of input.snapshot.edges) {
    if (edge.child.kind !== "lead") continue;
    const key = leadRefKey(edge.child.lead);
    const existing = edgeByChildLeadKey.get(key);
    if (existing === undefined || edge.revision > existing.revision) {
      edgeByChildLeadKey.set(key, edge);
    }
  }
  const latestBindings = latestBindingsByLeadKey(input.snapshot);

  const seenThreadKeys = new Set<string>([threadKey(input.currentRef)]);
  const visitedLeadKeys = new Set<string>();
  const chain: LeadBreadcrumb[] = [];
  let mirrorsOf: ReturnType<typeof verifiedLeadMirrors> | null = null;
  let parent = startEdge.parent;
  while (parent !== null) {
    const key = leadRefKey(parent);
    if (visitedLeadKeys.has(key)) break;
    visitedLeadKeys.add(key);

    const latest = latestBindings.get(key);
    const binding = latest?.state === "active" ? latest : null;
    const ref: ScopedThreadRef | null =
      binding === null
        ? null
        : { environmentId: binding.target.environmentId, threadId: binding.target.threadId };
    if (
      ref === null ||
      (!seenThreadKeys.has(threadKey(ref)) && input.isThreadHidden?.(ref) !== true)
    ) {
      const shell = ref === null ? null : input.shellForRef(ref);
      const keepsDefaultOrchestratorName =
        ref !== null &&
        isProjectOrchestratorThread({ environmentId: ref.environmentId, id: ref.threadId }) &&
        (shell === null || shell.title === "Orchestrator");
      chain.push({
        key,
        lead: parent,
        ref,
        reachable:
          ref !== null &&
          (ref.environmentId === input.currentRef.environmentId ||
            input.isEnvironmentReachable?.(ref.environmentId) === true),
        title: keepsDefaultOrchestratorName ? null : (shell?.title ?? parent.leadId),
        freshness:
          input.freshnessForEnvironment?.(ref?.environmentId ?? parent.homeEnvironmentId) ??
          (shell === null ? null : resolveFreshnessForEnvironment(null, undefined, shell)),
      });
    }
    if (ref !== null) seenThreadKeys.add(threadKey(ref));

    if (!isMirrorBinding(latest)) {
      parent = edgeByChildLeadKey.get(key)?.parent ?? null;
      continue;
    }
    // A mirror, retired or not: whatever parent its home gives it is not followed.
    parent = null;
    const ownLead = ref === null ? null : findActiveLeadBindingForThread(input.snapshot, ref);
    if (ownLead === null) continue;
    mirrorsOf ??= verifiedLeadMirrors(input.snapshot, input.mirrorLinks?.());
    const ownKey = leadRefKey(ownLead.lead);
    if (
      !visitedLeadKeys.has(ownKey) &&
      mirrorsOf(ownLead).some((mirror) => leadRefKey(mirror.lead) === key)
    ) {
      visitedLeadKeys.add(ownKey);
      parent = edgeByChildLeadKey.get(ownKey)?.parent ?? null;
    }
  }
  return chain.length === 0 ? EMPTY_LEAD_BREADCRUMBS : chain.reverse();
}

function sameLeadBreadcrumb(left: LeadBreadcrumb, right: LeadBreadcrumb): boolean {
  return (
    left.key === right.key &&
    left.title === right.title &&
    left.freshness === right.freshness &&
    left.reachable === right.reachable &&
    left.ref?.environmentId === right.ref?.environmentId &&
    left.ref?.threadId === right.ref?.threadId
  );
}

export type ScopedPendingCardKind = "question" | "approval" | "secret" | "sign-in";

export interface ScopedPendingCardTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly kind: ScopedPendingCardKind;
  readonly requestId: RuntimeRequestId | TurnItemId;
  readonly revision: string;
}

interface ScopedPendingCardBase {
  readonly key: string;
  readonly target: ScopedPendingCardTarget;
  readonly thread: EnvironmentThreadShell;
  readonly title: string;
  readonly createdAt: string;
}

export type ScopedLeadPendingCard =
  | (ScopedPendingCardBase & {
      readonly kind: "question";
      readonly question: ThreadPendingUserInput;
    })
  | (ScopedPendingCardBase & {
      readonly kind: "approval";
      readonly approval: ThreadPendingApproval;
    })
  | (ScopedPendingCardBase & {
      readonly kind: "secret";
      readonly item: SecretRequestItem;
      readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
    })
  | (ScopedPendingCardBase & {
      readonly kind: "sign-in";
      readonly providerThreadId: ProviderThreadId;
      readonly server: string;
      readonly noticeAt: number;
    });

export function scopedPendingCardKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  kind: ScopedPendingCardKind,
  requestId: RuntimeRequestId | TurnItemId,
): string {
  return JSON.stringify([environmentId, threadId, kind, requestId]);
}

/**
 * The environment that owns a card's request when it is not the one showing the card, so every
 * client names the machine an answer goes to. Null for a request on the viewed thread's own machine.
 */
export function pendingCardHostEnvironmentId(
  card: Pick<ScopedLeadPendingCard, "target">,
  viewedEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  return card.target.environmentId === viewedEnvironmentId ? null : card.target.environmentId;
}

const CARD_KIND_PRIORITY: Readonly<Record<ScopedPendingCardKind, number>> = {
  approval: 0,
  question: 1,
  secret: 2,
  "sign-in": 3,
};

function comparePendingCards(
  left: Pick<ScopedLeadPendingCard, "key" | "kind" | "createdAt">,
  right: Pick<ScopedLeadPendingCard, "key" | "kind" | "createdAt">,
): number {
  const priorityDelta = CARD_KIND_PRIORITY[left.kind] - CARD_KIND_PRIORITY[right.kind];
  if (priorityDelta !== 0) return priorityDelta;
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1;
  }
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

/**
 * Orders scoped pending cards deterministically while keeping the card the user is currently
 * interacting with (`stickyFrontKey`) pinned at index 0 so new arrivals never swap out an active form.
 */
export function orderStickyPendingCards<
  Card extends Pick<ScopedLeadPendingCard, "key" | "kind" | "createdAt">,
>(cards: ReadonlyArray<Card>, stickyFrontKey: string | null): ReadonlyArray<Card> {
  if (cards.length <= 1) return cards;
  const sorted = [...cards].sort(comparePendingCards);
  if (stickyFrontKey === null) return sorted;
  const stickyIndex = sorted.findIndex((card) => card.key === stickyFrontKey);
  if (stickyIndex <= 0) return sorted;
  const [sticky] = sorted.splice(stickyIndex, 1);
  sorted.unshift(sticky!);
  return sorted;
}

/**
 * Non-jumping sticky order for interactive card stacks: interacting with a card never jumps it
 * mid-gesture before its click/press resolves, while preventing any newly arriving card from
 * inserting ahead of the active card until it settles.
 */
export function reconcileStickyPendingCards<
  Card extends Pick<ScopedLeadPendingCard, "key" | "kind" | "createdAt">,
>(
  cards: ReadonlyArray<Card>,
  previousOrderKeys: ReadonlyArray<string>,
  interactedKey: string | null,
): ReadonlyArray<Card> {
  if (cards.length <= 1) return cards;
  const defaultOrdered = [...cards].sort(comparePendingCards);
  if (interactedKey === null || !cards.some((card) => card.key === interactedKey)) {
    return defaultOrdered;
  }

  const byKey = new Map(cards.map((card) => [card.key, card]));
  const interactedPrevIndex = previousOrderKeys.indexOf(interactedKey);
  if (interactedPrevIndex === -1) {
    return defaultOrdered;
  }

  // Keep every existing card up through `interactedKey` in its prior visual order so neither
  // the interacted card nor anything above it shifts mid-gesture; place new arrivals after it.
  const pinned: Card[] = [];
  const pinnedKeys = new Set<string>();
  for (let index = 0; index <= interactedPrevIndex; index += 1) {
    const key = previousOrderKeys[index]!;
    const card = byKey.get(key);
    if (card !== undefined) {
      pinned.push(card);
      pinnedKeys.add(key);
    }
  }
  const tail = defaultOrdered.filter((card) => !pinnedKeys.has(card.key));
  return [...pinned, ...tail];
}

export interface McpSignInNoticeLookup {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly server: string;
  readonly noticeAt: number;
}

/**
 * Extracts every actionable pending card (`question`, `approval`, `secret`, `sign-in`) owned by
 * one worker thread, always addressing the owning worker's exact `(environmentId, threadId, requestId)`.
 */
export function extractThreadPendingCards(input: {
  readonly thread: EnvironmentThreadShell;
  readonly pendingRequests: PendingThreadRequests | null;
  readonly visibleTurnItems?: ReadonlyArray<ThreadStructureVisibleTurnItem> | undefined;
  readonly isMcpSignInSettled?: ((notice: McpSignInNoticeLookup) => boolean) | undefined;
}): ReadonlyArray<ScopedLeadPendingCard> {
  const { thread, pendingRequests, visibleTurnItems } = input;
  const cards: ScopedLeadPendingCard[] = [];

  for (const approval of pendingRequests?.approvals ?? []) {
    const key = scopedPendingCardKey(
      thread.environmentId,
      thread.id,
      "approval",
      approval.requestId,
    );
    cards.push({
      kind: "approval",
      key,
      target: {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        threadId: thread.id,
        kind: "approval",
        requestId: approval.requestId,
        revision: approval.createdAt,
      },
      thread,
      title: thread.title,
      approval,
      createdAt: approval.createdAt,
    });
  }

  for (const question of pendingRequests?.userInputs ?? []) {
    const key = scopedPendingCardKey(
      thread.environmentId,
      thread.id,
      "question",
      question.requestId,
    );
    cards.push({
      kind: "question",
      key,
      target: {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        threadId: thread.id,
        kind: "question",
        requestId: question.requestId,
        revision: question.createdAt,
      },
      thread,
      title: thread.title,
      question,
      createdAt: question.createdAt,
    });
  }

  for (const row of visibleTurnItems ?? []) {
    const { item } = row;
    if (item.type === "secret_request") {
      if (row.visibility !== "local" || row.sourceThreadId !== thread.id) continue;
      const display = secretRequestDisplay(item, row.visibility);
      if (display.kind !== "pending") continue;
      const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      const key = scopedPendingCardKey(thread.environmentId, thread.id, "secret", item.id);
      cards.push({
        kind: "secret",
        key,
        target: {
          environmentId: thread.environmentId,
          projectId: thread.projectId,
          threadId: thread.id,
          kind: "secret",
          requestId: item.id,
          revision: DateTime.formatIso(item.updatedAt),
        },
        thread,
        title: thread.title,
        item,
        visibility: row.visibility,
        createdAt,
      });
      continue;
    }

    if (
      item.type === "system_notice" &&
      item.mcpSignIn !== undefined &&
      item.providerThreadId !== null
    ) {
      // Exclude inherited/forked notices; only the thread that owns the notice owns the sign-in.
      if (
        row.visibility !== "local" ||
        row.sourceThreadId !== thread.id ||
        item.threadId !== thread.id
      ) {
        continue;
      }
      const noticeAt = DateTime.toEpochMillis(item.updatedAt);
      if (
        input.isMcpSignInSettled?.({
          environmentId: thread.environmentId,
          threadId: thread.id,
          server: item.mcpSignIn.server,
          noticeAt,
        }) === true
      ) {
        continue;
      }
      const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      const key = scopedPendingCardKey(thread.environmentId, thread.id, "sign-in", item.id);
      cards.push({
        kind: "sign-in",
        key,
        target: {
          environmentId: thread.environmentId,
          projectId: thread.projectId,
          threadId: thread.id,
          kind: "sign-in",
          requestId: item.id,
          revision: DateTime.formatIso(item.updatedAt),
        },
        thread,
        title: thread.title,
        providerThreadId: item.providerThreadId,
        server: item.mcpSignIn.server,
        noticeAt,
        createdAt,
      });
    }
  }

  return cards;
}

function samePendingCard(left: ScopedLeadPendingCard, right: ScopedLeadPendingCard): boolean {
  if (
    left.key !== right.key ||
    left.kind !== right.kind ||
    left.title !== right.title ||
    left.target.revision !== right.target.revision ||
    left.target.projectId !== right.target.projectId
  ) {
    return false;
  }
  switch (left.kind) {
    case "approval":
      return right.kind === "approval" && left.approval === right.approval;
    case "question":
      return right.kind === "question" && left.question === right.question;
    case "secret":
      return right.kind === "secret" && left.item === right.item;
    case "sign-in":
      return (
        right.kind === "sign-in" &&
        left.server === right.server &&
        left.providerThreadId === right.providerThreadId &&
        left.noticeAt === right.noticeAt
      );
  }
}

function threadNeedsRuntimeRequests(shell: EnvironmentThreadShell): boolean {
  return shellHasPendingAttention(shell);
}

/**
 * Bounded to an active lead's supervised descendants: inspects turn items while a supervised
 * worker is active, waiting, or holds background work so standalone MCP sign-in notices and
 * pending secret requests surface even without a `pendingRuntimeRequest`.
 */
function supervisedWorkerMayHaveTurnCards(shell: EnvironmentThreadShell): boolean {
  if (shellHasPendingAttention(shell)) return true;
  if (backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks)) return true;
  const status = shell.source.activityRunStatus ?? shell.runtime?.status ?? shell.source.status;
  return (
    status === "running" ||
    status === "waiting" ||
    status === "starting" ||
    status === "preparing" ||
    status === "queued" ||
    shell.blockedOnThreadWait === true ||
    shell.remoteWorking === true
  );
}

const EMPTY_HIDDEN_KEYS: ReadonlySet<string> = new Set();

/**
 * Shared reactive atoms for scoped pending cards and supervised worker summaries across all clients.
 * Non-leads short-circuit to direct child approvals without subscribing to child transcripts;
 * active leads subscribe only to their supervised descendants that may carry pending requests.
 */
export function createLeadPendingRequestAtoms(input: {
  readonly mergedSnapshotAtom: Atom.Atom<LeadSupervisionSnapshot>;
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly quietVisibleTurnItemsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<ThreadStructureVisibleTurnItem>>;
  readonly freshnessByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, LeadSupervisionFreshness>
  >;
  readonly quietThreadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly hiddenThreadKeysAtom?: Atom.Atom<ReadonlySet<string>> | undefined;
  /** Which environments vouch for which mirrors. Without it no mirror's workers or requests show. */
  readonly mirrorLinksAtom?: Atom.Atom<LeadMirrorLinks> | undefined;
  /** Whether a thread on `environmentId` opens from one on `via`. Without it only `via`'s own do. */
  readonly threadReachableAtom?:
    | ((target: {
        readonly via: EnvironmentId;
        readonly environmentId: EnvironmentId;
      }) => Atom.Atom<boolean>)
    | undefined;
  readonly mcpSignedInAtom?:
    | ((
        environmentId: EnvironmentId,
        notice: { readonly threadId: ThreadId; readonly server: string; readonly noticeAt: number },
      ) => Atom.Atom<boolean>)
    | undefined;
  readonly settingsValueAtom?:
    | ((environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>)
    | undefined;
}) {
  const emptyCardsAtom = Atom.make<ReadonlyArray<ScopedLeadPendingCard>>([]);

  const pendingCardsFamily = Atom.family((key: string) => {
    const parentRef = parseThreadKey(key);
    let previous: ReadonlyArray<ScopedLeadPendingCard> = [];

    return Atom.make((get): ReadonlyArray<ScopedLeadPendingCard> => {
      const snapshot = get(input.mergedSnapshotAtom);
      const activeBinding = findActiveLeadBindingForThread(snapshot, parentRef);
      const hiddenKeys =
        input.hiddenThreadKeysAtom === undefined
          ? EMPTY_HIDDEN_KEYS
          : get(input.hiddenThreadKeysAtom);

      // Early return for non-leads: preserve existing child-approval-only subscriptions without
      // opening live transcript streams on ordinary parent threads.
      if (activeBinding === null) {
        const next: ScopedLeadPendingCard[] = [];
        for (const child of get(input.childThreadInputsAtom(parentRef))) {
          if (!child.hasPendingApprovals) continue;
          const childKey = threadKey({ environmentId: child.environmentId, threadId: child.id });
          if (hiddenKeys.has(childKey)) continue;
          const ref: ScopedThreadRef = { environmentId: child.environmentId, threadId: child.id };
          const pendingRequests = get(input.pendingRequestsAtom(ref));
          const cards = extractThreadPendingCards({
            thread: child,
            pendingRequests:
              pendingRequests === null
                ? null
                : { approvals: pendingRequests.approvals, userInputs: [] },
          });
          for (const card of cards) next.push(card);
        }
        const ordered = orderStickyPendingCards(next, null);
        if (
          ordered.length === previous.length &&
          ordered.every((card, index) => samePendingCard(previous[index]!, card))
        ) {
          return previous;
        }
        previous = ordered;
        return ordered;
      }

      const candidateShells = new Map<string, EnvironmentThreadShell>();
      const supervisedKeys = new Set<string>();

      for (const child of get(input.childThreadInputsAtom(parentRef))) {
        const childKey = threadKey({ environmentId: child.environmentId, threadId: child.id });
        if (hiddenKeys.has(childKey)) continue;
        candidateShells.set(childKey, child);
      }

      const mirrorLinks =
        input.mirrorLinksAtom === undefined ? undefined : get(input.mirrorLinksAtom);
      for (const ref of collectSupervisedDescendantThreadRefs(
        snapshot,
        activeBinding,
        mirrorLinks,
        hiddenKeys,
      )) {
        const refKey = threadKey(ref);
        supervisedKeys.add(refKey);
        if (candidateShells.has(refKey)) continue;
        const shell = get(input.quietThreadShellAtom(ref));
        if (shell !== null) candidateShells.set(refKey, shell);
      }

      const isMcpSignInSettled = (notice: McpSignInNoticeLookup): boolean => {
        if (
          input.mcpSignedInAtom !== undefined &&
          get(
            input.mcpSignedInAtom(notice.environmentId, {
              threadId: notice.threadId,
              server: notice.server,
              noticeAt: notice.noticeAt,
            }),
          )
        ) {
          return true;
        }
        if (input.settingsValueAtom !== undefined) {
          const settings = get(input.settingsValueAtom(notice.environmentId));
          if (settings !== null) {
            if (settings.dismissedMcpSignIns?.includes(notice.server) === true) return true;
            if (isAgentMcpServerOff(settings, notice.server)) return true;
          }
        }
        return false;
      };

      const next: ScopedLeadPendingCard[] = [];
      for (const [candidateKey, shell] of candidateShells) {
        const isSupervised = supervisedKeys.has(candidateKey);
        const readRuntime = threadNeedsRuntimeRequests(shell);
        const readTurnItems = isSupervised && supervisedWorkerMayHaveTurnCards(shell);
        if (!readRuntime && !readTurnItems) continue;
        const ref: ScopedThreadRef = { environmentId: shell.environmentId, threadId: shell.id };
        const pendingRequests = readRuntime ? get(input.pendingRequestsAtom(ref)) : null;
        const visibleTurnItems = readTurnItems
          ? get(input.quietVisibleTurnItemsAtom(ref))
          : undefined;
        const cards = extractThreadPendingCards({
          thread: shell,
          pendingRequests,
          visibleTurnItems,
          isMcpSignInSettled,
        });
        for (const card of cards) next.push(card);
      }

      const ordered = orderStickyPendingCards(next, null);
      if (
        ordered.length === previous.length &&
        ordered.every((card, index) => samePendingCard(previous[index]!, card))
      ) {
        return previous;
      }
      previous = ordered;
      return ordered;
    }).pipe(Atom.withLabel(`lead-presentation:pending-cards:${key}`));
  });

  const leadWorkersFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): LeadWorkersProjection => {
      const snapshot = get(input.mergedSnapshotAtom);
      const shells = get(input.quietThreadShellsAtom);
      const hiddenThreadKeys =
        input.hiddenThreadKeysAtom === undefined
          ? EMPTY_HIDDEN_KEYS
          : get(input.hiddenThreadKeysAtom);
      const shellsByKey = new Map<string, EnvironmentThreadShell>();
      for (const shell of shells) {
        shellsByKey.set(
          threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
          shell,
        );
      }
      const pendingCards = get(pendingCardsFamily(key));
      const pendingCountByThreadKey = new Map<string, number>();
      for (const card of pendingCards) {
        const cardThreadKey = threadKey({
          environmentId: card.target.environmentId,
          threadId: card.target.threadId,
        });
        pendingCountByThreadKey.set(
          cardThreadKey,
          (pendingCountByThreadKey.get(cardThreadKey) ?? 0) + 1,
        );
      }
      const freshnessByEnvironment = get(input.freshnessByEnvironmentAtom);
      return deriveLeadWorkersProjection({
        currentRef: ref,
        snapshot,
        shellsByKey,
        freshnessByEnvironment,
        pendingCountByThreadKey,
        hiddenThreadKeys,
        // Only a lead reads the links: reading them starts the link-name reads behind them.
        mirrorLinks:
          input.mirrorLinksAtom === undefined ||
          findActiveLeadBindingForThread(snapshot, ref) === null
            ? undefined
            : get(input.mirrorLinksAtom),
      });
    }).pipe(Atom.withLabel(`lead-presentation:workers:${key}`));
  });

  const emptyWorkersProjection: LeadWorkersProjection = {
    leadBinding: null,
    rows: [],
    groups: [],
    counts: emptyCounts(),
    totalCount: 0,
    needsUserCount: 0,
    activeCount: 0,
    hasSupervisedEdges: false,
  };
  const emptyWorkersAtom = Atom.make<LeadWorkersProjection>(emptyWorkersProjection);

  const breadcrumbsFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_LEAD_BREADCRUMBS;
    return Atom.make((get): ReadonlyArray<LeadBreadcrumb> => {
      // Shells, freshness and hidden tags are read only for a thread that has a parent lead.
      const next = deriveLeadBreadcrumbs({
        currentRef: ref,
        snapshot: get(input.mergedSnapshotAtom),
        shellForRef: (target) => get(input.quietThreadShellAtom(target)),
        freshnessForEnvironment: (environmentId) =>
          get(input.freshnessByEnvironmentAtom).get(environmentId),
        isThreadHidden: (target) =>
          input.hiddenThreadKeysAtom !== undefined &&
          get(input.hiddenThreadKeysAtom).has(threadKey(target)),
        mirrorLinks: () =>
          input.mirrorLinksAtom === undefined ? undefined : get(input.mirrorLinksAtom),
        isEnvironmentReachable: (environmentId) =>
          input.threadReachableAtom !== undefined &&
          get(input.threadReachableAtom({ via: ref.environmentId, environmentId })),
      });
      if (
        next.length === previous.length &&
        next.every((crumb, index) => sameLeadBreadcrumb(previous[index]!, crumb))
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`lead-presentation:breadcrumbs:${key}`));
  });
  const emptyBreadcrumbsAtom = Atom.make(EMPTY_LEAD_BREADCRUMBS);

  return {
    breadcrumbsAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? emptyBreadcrumbsAtom : breadcrumbsFamily(threadKey(ref)),
    pendingCardsAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? emptyCardsAtom : pendingCardsFamily(threadKey(ref)),
    workersAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? emptyWorkersAtom : leadWorkersFamily(threadKey(ref)),
  };
}

export function createLeadFullActivityStore(label: string) {
  const mapAtom = Atom.make<Readonly<Record<string, boolean>>>({}).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${label}-map`),
  );
  const falseAtom = Atom.make(false);
  const family = Atom.family((key: string) =>
    Atom.make((get) => get(mapAtom)[key] === true).pipe(Atom.withLabel(`${label}:${key}`)),
  );
  return {
    mapAtom,
    atomForKey: (key: string | null): Atom.Atom<boolean> =>
      key === null ? falseAtom : family(key),
    toggle: (
      current: Readonly<Record<string, boolean>>,
      key: string,
    ): Readonly<Record<string, boolean>> => ({
      ...current,
      [key]: current[key] !== true,
    }),
  };
}
