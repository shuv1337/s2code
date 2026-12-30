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
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { formatModelSlugName } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { secretRequestDisplay, type SecretRequestItem } from "../secretRequest.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import {
  findActiveBindingByLeadRef,
  findActiveLeadBindingForThread,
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

function shellHasPendingAttention(shell: EnvironmentThreadShell | null | undefined): boolean {
  if (shell == null) return false;
  return (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.pendingSubagentRequest != null ||
    shell.source.pendingRuntimeRequest != null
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

export interface DeriveLeadWorkersProjectionInput {
  readonly currentRef: ScopedThreadRef;
  readonly snapshot: LeadSupervisionSnapshot;
  readonly shellsByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly nativeRows?: ReadonlyArray<ThreadSubagentOverviewRow> | undefined;
  readonly freshnessByEnvironment?: ReadonlyMap<EnvironmentId, LeadWorkerFreshness> | undefined;
  readonly pendingCountByThreadKey?: ReadonlyMap<string, number> | undefined;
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

  const activeBindingByLeadKey = new Map<string, LeadBinding>();
  for (const binding of input.snapshot.bindings) {
    if (binding.state !== "active") continue;
    const key = leadRefKey(binding.lead);
    const existing = activeBindingByLeadKey.get(key);
    if (existing === undefined || binding.generation > existing.generation) {
      activeBindingByLeadKey.set(key, binding);
    }
  }

  const edgesByParentLeadKey = new Map<string, SupervisionEdge[]>();
  for (const edge of input.snapshot.edges) {
    if (edge.parent === null) continue;
    const parentKey = leadRefKey(edge.parent);
    const list = edgesByParentLeadKey.get(parentKey);
    if (list) list.push(edge);
    else edgesByParentLeadKey.set(parentKey, [edge]);
  }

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

  const consumedThreadKeys = new Set<string>([threadKey(input.currentRef)]);
  const visitedLeadKeys = new Set<string>();
  let hasSupervisedEdges = false;

  const buildSupervisedChildren = (parentLead: LeadRef, depth: number): MutableWorkerTreeNode[] => {
    const parentKey = leadRefKey(parentLead);
    if (visitedLeadKeys.has(parentKey)) return [];
    visitedLeadKeys.add(parentKey);

    const edges = edgesByParentLeadKey.get(parentKey) ?? [];
    const nodes: MutableWorkerTreeNode[] = [];
    for (const edge of edges) {
      hasSupervisedEdges = true;
      if (edge.child.kind === "lead") {
        const childLead = edge.child.lead;
        const childLeadKey = leadRefKey(childLead);
        if (visitedLeadKeys.has(childLeadKey)) continue;
        const childBinding = activeBindingByLeadKey.get(childLeadKey) ?? null;
        const ref: ScopedThreadRef | null =
          childBinding === null
            ? null
            : {
                environmentId: childBinding.target.environmentId,
                threadId: childBinding.target.threadId,
              };
        const scopedKey = ref === null ? null : threadKey(ref);
        if (scopedKey !== null) {
          if (consumedThreadKeys.has(scopedKey)) continue;
          consumedThreadKeys.add(scopedKey);
        }
        const shell = scopedKey === null ? null : (input.shellsByKey.get(scopedKey) ?? null);
        const nativeRow = scopedKey === null ? null : (nativeRowByScopedKey.get(scopedKey) ?? null);
        const freshness = resolveFreshnessForEnvironment(
          ref?.environmentId ?? childLead.homeEnvironmentId,
          input.freshnessByEnvironment,
          shell,
        );
        const pendingCount =
          scopedKey === null
            ? 0
            : Math.max(
                input.pendingCountByThreadKey?.get(scopedKey) ?? 0,
                shellHasPendingAttention(shell) ? 1 : 0,
              );
        const health = classifyLeadWorkerHealth({ shell, nativeRow, pendingCount, freshness });
        const children = buildSupervisedChildren(childLead, depth + 1);
        const sortTimeMs = Math.max(
          parseTimestampMs(shell?.updatedAt),
          parseTimestampMs(edge.changedAt),
          nativeRow?.sortTimeMs ?? 0,
        );
        nodes.push({
          row: {
            key: `lead:${childLeadKey}`,
            ref,
            projectId: shell?.projectId ?? childBinding?.target.projectId ?? null,
            title: shell?.title ?? nativeRow?.subagent?.title ?? childLead.leadId,
            parentLead,
            leadBinding: childBinding,
            ownership: edge.ownership,
            depth,
            health,
            treeHealth: health,
            freshness,
            pendingCount,
            shell,
            nativeRow,
            modelLabel: rowModelLabel(shell, nativeRow),
            sortTimeMs,
          },
          children,
        });
        continue;
      }

      const ref: ScopedThreadRef = {
        environmentId: edge.child.environmentId,
        threadId: edge.child.threadId,
      };
      const scopedKey = threadKey(ref);
      if (consumedThreadKeys.has(scopedKey)) continue;
      consumedThreadKeys.add(scopedKey);

      const shell = input.shellsByKey.get(scopedKey) ?? null;
      const nativeRow = nativeRowByScopedKey.get(scopedKey) ?? null;
      const freshness = resolveFreshnessForEnvironment(
        ref.environmentId,
        input.freshnessByEnvironment,
        shell,
      );
      const pendingCount = Math.max(
        input.pendingCountByThreadKey?.get(scopedKey) ?? 0,
        shellHasPendingAttention(shell) ? 1 : 0,
      );
      const health = classifyLeadWorkerHealth({ shell, nativeRow, pendingCount, freshness });
      const sortTimeMs = Math.max(
        parseTimestampMs(shell?.updatedAt),
        parseTimestampMs(edge.changedAt),
        nativeRow?.sortTimeMs ?? 0,
      );
      nodes.push({
        row: {
          key: `worker:${scopedKey}`,
          ref,
          projectId: shell?.projectId ?? edge.child.projectId,
          title: shell?.title ?? nativeRow?.subagent?.title ?? ref.threadId,
          parentLead,
          leadBinding: null,
          ownership: edge.ownership,
          depth,
          health,
          treeHealth: health,
          freshness,
          pendingCount,
          shell,
          nativeRow,
          modelLabel: rowModelLabel(shell, nativeRow),
          sortTimeMs,
        },
        children: [],
      });
    }
    return nodes;
  };

  const topLevelNodes: MutableWorkerTreeNode[] =
    leadBinding === null ? [] : buildSupervisedChildren(leadBinding.lead, 0);

  // Add remaining native subagent rows not already deduplicated into supervised edges.
  const nativeStack: MutableWorkerTreeNode[] = [];
  for (const nativeRow of nativeRows) {
    const ref = nativeRowScopedRef(nativeRow, input.currentRef.environmentId);
    const scopedKey = ref === null ? null : threadKey(ref);
    if (scopedKey !== null && consumedThreadKeys.has(scopedKey)) {
      continue;
    }
    if (scopedKey !== null) consumedThreadKeys.add(scopedKey);
    const shell = scopedKey === null ? null : (input.shellsByKey.get(scopedKey) ?? null);
    const freshness = resolveFreshnessForEnvironment(
      ref?.environmentId ?? input.currentRef.environmentId,
      input.freshnessByEnvironment,
      shell,
    );
    const pendingCount =
      scopedKey === null
        ? 0
        : Math.max(
            input.pendingCountByThreadKey?.get(scopedKey) ?? 0,
            shellHasPendingAttention(shell) ? 1 : 0,
          );
    const health = classifyLeadWorkerHealth({ shell, nativeRow, pendingCount, freshness });
    const title =
      shell?.title ??
      nativeRow.childShell?.title ??
      nativeRow.subagent?.title ??
      nativeRow.childThreadId ??
      nativeRow.key;

    while (
      nativeStack.length > 0 &&
      nativeStack[nativeStack.length - 1]!.row.depth >= nativeRow.depth
    ) {
      nativeStack.pop();
    }
    const parent = nativeStack[nativeStack.length - 1];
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
    nativeStack.push(node);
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
 * Collects every descendant scoped thread ref reachable under `leadRef` in the supervision graph,
 * walking nested `PM -> Lead -> Lead -> Worker` chains without cycles.
 */
function collectSupervisedDescendantThreadRefs(
  snapshot: LeadSupervisionSnapshot,
  leadRef: LeadRef,
): ReadonlyArray<ScopedThreadRef> {
  const edgesByParent = new Map<string, SupervisionEdge[]>();
  for (const edge of snapshot.edges) {
    if (edge.parent === null) continue;
    const key = leadRefKey(edge.parent);
    const list = edgesByParent.get(key);
    if (list) list.push(edge);
    else edgesByParent.set(key, [edge]);
  }
  const visitedLeads = new Set<string>();
  const seenThreads = new Set<string>();
  const refs: ScopedThreadRef[] = [];

  const walk = (parent: LeadRef): void => {
    const key = leadRefKey(parent);
    if (visitedLeads.has(key)) return;
    visitedLeads.add(key);
    for (const edge of edgesByParent.get(key) ?? []) {
      if (edge.child.kind === "lead") {
        const binding = findActiveBindingByLeadRef(snapshot, edge.child.lead);
        if (binding !== null) {
          const ref: ScopedThreadRef = {
            environmentId: binding.target.environmentId,
            threadId: binding.target.threadId,
          };
          const tk = threadKey(ref);
          if (!seenThreads.has(tk)) {
            seenThreads.add(tk);
            refs.push(ref);
          }
        }
        walk(edge.child.lead);
        continue;
      }
      const ref: ScopedThreadRef = {
        environmentId: edge.child.environmentId,
        threadId: edge.child.threadId,
      };
      const tk = threadKey(ref);
      if (!seenThreads.has(tk)) {
        seenThreads.add(tk);
        refs.push(ref);
      }
    }
  };

  walk(leadRef);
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
      return sentMessageFromToolItem(item) !== null;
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
        item.mcpSignIn?.requested === true || item.level === "error" || item.level === "warning"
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

const CARD_KIND_PRIORITY: Readonly<Record<ScopedPendingCardKind, number>> = {
  approval: 0,
  question: 1,
  secret: 2,
  "sign-in": 3,
};

/**
 * Orders scoped pending cards deterministically while keeping the card the user is currently
 * interacting with (`stickyFrontKey`) pinned at index 0 so new arrivals never swap out an active form.
 */
export function orderStickyPendingCards<
  Card extends Pick<ScopedLeadPendingCard, "key" | "kind" | "createdAt">,
>(cards: ReadonlyArray<Card>, stickyFrontKey: string | null): ReadonlyArray<Card> {
  if (cards.length <= 1) return cards;
  const sorted = [...cards].sort((left, right) => {
    const priorityDelta = CARD_KIND_PRIORITY[left.kind] - CARD_KIND_PRIORITY[right.kind];
    if (priorityDelta !== 0) return priorityDelta;
    if (left.createdAt !== right.createdAt) {
      return left.createdAt < right.createdAt ? -1 : 1;
    }
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
  if (stickyFrontKey === null) return sorted;
  const stickyIndex = sorted.findIndex((card) => card.key === stickyFrontKey);
  if (stickyIndex <= 0) return sorted;
  const [sticky] = sorted.splice(stickyIndex, 1);
  sorted.unshift(sticky!);
  return sorted;
}

/**
 * Extracts every actionable pending card (`question`, `approval`, `secret`, `sign-in`) owned by
 * one worker thread, always addressing the owning worker's exact `(environmentId, threadId, requestId)`.
 */
export function extractThreadPendingCards(input: {
  readonly thread: EnvironmentThreadShell;
  readonly pendingRequests: PendingThreadRequests | null;
  readonly visibleTurnItems?: ReadonlyArray<ThreadStructureVisibleTurnItem> | undefined;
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
      item.mcpSignIn?.requested === true &&
      item.providerThreadId !== null
    ) {
      const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      const noticeAt = DateTime.toEpochMillis(item.updatedAt);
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

function threadNeedsDetailForPendingCards(shell: EnvironmentThreadShell): boolean {
  return (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.pendingSubagentRequest != null ||
    shell.source.pendingRuntimeRequest != null ||
    shell.pendingBackgroundTasks.length > 0
  );
}

/**
 * Shared reactive atoms for scoped pending cards and supervised worker summaries across all clients.
 * Subscribes to thread detail only for descendant workers that currently signal pending input.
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
}) {
  const emptyCardsAtom = Atom.make<ReadonlyArray<ScopedLeadPendingCard>>([]);

  const pendingCardsFamily = Atom.family((key: string) => {
    const parentRef = parseThreadKey(key);
    let previous: ReadonlyArray<ScopedLeadPendingCard> = [];

    return Atom.make((get): ReadonlyArray<ScopedLeadPendingCard> => {
      const snapshot = get(input.mergedSnapshotAtom);
      const activeBinding = findActiveLeadBindingForThread(snapshot, parentRef);

      const candidateShells = new Map<string, EnvironmentThreadShell>();

      for (const child of get(input.childThreadInputsAtom(parentRef))) {
        candidateShells.set(
          threadKey({ environmentId: child.environmentId, threadId: child.id }),
          child,
        );
      }

      if (activeBinding !== null) {
        const supervisedRefs = collectSupervisedDescendantThreadRefs(snapshot, activeBinding.lead);
        for (const ref of supervisedRefs) {
          const refKey = threadKey(ref);
          if (candidateShells.has(refKey)) continue;
          const shell = get(input.quietThreadShellAtom(ref));
          if (shell !== null) candidateShells.set(refKey, shell);
        }
      }

      const next: ScopedLeadPendingCard[] = [];
      for (const shell of candidateShells.values()) {
        if (!threadNeedsDetailForPendingCards(shell)) continue;
        const ref: ScopedThreadRef = { environmentId: shell.environmentId, threadId: shell.id };
        const pendingRequests = get(input.pendingRequestsAtom(ref));
        // Only read visible turn items when a non-runtime request (secret/sign-in) may be present
        // or the thread is actively waiting on user input.
        const visibleTurnItems =
          shell.hasPendingUserInput ||
          shell.pendingSubagentRequest === "user_input" ||
          shell.pendingBackgroundTasks.length > 0
            ? get(input.quietVisibleTurnItemsAtom(ref))
            : undefined;
        const cards = extractThreadPendingCards({
          thread: shell,
          pendingRequests,
          visibleTurnItems,
        });
        for (const card of cards) {
          // Non-supervised child threads only bubble approvals (preserving existing ChildThreadApprovals
          // semantics for ordinary non-lead parents); active leads bubble all 4 card kinds.
          if (activeBinding === null && card.kind !== "approval") continue;
          next.push(card);
        }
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
      const shellsByKey = new Map<string, EnvironmentThreadShell>();
      for (const shell of shells) {
        shellsByKey.set(
          threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
          shell,
        );
      }
      const freshnessByEnvironment = get(input.freshnessByEnvironmentAtom);
      return deriveLeadWorkersProjection({
        currentRef: ref,
        snapshot,
        shellsByKey,
        freshnessByEnvironment,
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

  return {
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
