import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { LegendList } from "@legendapp/list/react-native";
import { scopeThreadShell, type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isProjectOrchestrator } from "@t3tools/client-runtime/state/project-orchestration";
import { orchestratorAccessLabel } from "@t3tools/client-runtime/state/orchestrator-status";
import {
  deriveThreadSubagentsOverview,
  deriveThreadTurnSubagents,
  hasAnyThreadSubagents,
  subagentThreadTarget,
  type SubagentThreadTarget,
  type ThreadSubagentOverviewRow,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { use, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { Button } from "../../components/ui/Button";
import { SheetPane } from "../../components/ui/SheetPane";
import { AppText as Text } from "../../components/ui/AppText";
import { TreeBranch, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps, TreeRowStop } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentServerConfig, useProjects, useQuietThreadShell } from "../../state/entities";
import {
  deriveLeadWorkersProjection,
  leadWorkerRowDetails,
  type LeadWorkerGroupBucket,
  type LeadWorkerHealth,
  type LeadWorkerRow,
} from "@t3tools/client-runtime/state/lead-presentation";
import {
  deriveLeadSubagentMenus,
  deriveLeadWorkerRowAction,
  type LeadSupervisionMenuItem,
} from "@t3tools/client-runtime/state/lead-supervision-commands";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  leadSupervisionControls,
  leadSupervisionSurface,
} from "../../state/leadSupervisionControls";
import {
  environmentThreadDetails,
  environmentThreadShells,
  leadPendingCardsAtom,
  leadSupervision,
  leadWorkersAtom,
  threadFamilies,
} from "../../state/threads";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { useThreadListActions } from "../home/useThreadListActions";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import {
  buildSubagentProviderLookup,
  SubagentMetadataSegments,
  type SubagentProviderLookup,
} from "./SubagentRow";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";
import { useVisibleElapsedClock } from "./use-visible-second-clock";
import { useSubagentStop } from "./useSubagentStop";
import { MetaSeparator, ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useLinkedThreadReach } from "../../state/linkedThread";

import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";

const CARD_RADIUS = LIST_SECTION_RADIUS;

type AgentNode = {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: AgentNode[];
};

type TrunkLine = { readonly level: number; readonly active: boolean };

type AgentsListItem =
  | {
      readonly kind: "agent";
      readonly key: string;
      readonly row: ThreadSubagentOverviewRow;
      readonly level: number;
      readonly branch: TreeRowProps["branch"];
      readonly stem: TreeRowProps["stem"];
      readonly trunkLines: ReadonlyArray<TrunkLine>;
      readonly firstInCard: boolean;
      readonly lastInCard: boolean;
      readonly topDivider: boolean;
      readonly gapBefore: boolean;
    }
  | {
      readonly kind: "workflow";
      readonly key: string;
      readonly row: ThreadSubagentOverviewRow;
      readonly group: SubagentWorkflowGroup;
      readonly subagent: OrchestrationV2Subagent;
      readonly gapBefore: boolean;
    };

/** Rebuilds the tree from rows flattened parent-first with their depth. */
function nestAgentRows(rows: ReadonlyArray<ThreadSubagentOverviewRow>): AgentNode[] {
  const roots: AgentNode[] = [];
  const path: AgentNode[] = [];
  for (const row of rows) {
    const node: AgentNode = { row, children: [] };
    while (path.length > 0 && path.at(-1)!.row.depth >= row.depth) path.pop();
    (path.at(-1)?.children ?? roots).push(node);
    path.push(node);
  }
  return roots;
}

/**
 * Flattens agent trees and workflow cards into virtualizable rows while preserving grouped card
 * corners, hairline dividers, and ancestor vertical trunk rails.
 */
function flattenOverviewToListItems(
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  startWithGap: boolean,
): AgentsListItem[] {
  const items: AgentsListItem[] = [];
  let pendingCardRows: Array<{
    readonly row: ThreadSubagentOverviewRow;
    readonly level: number;
    readonly branch: TreeRowProps["branch"];
    readonly stem: TreeRowProps["stem"];
    readonly trunkLines: ReadonlyArray<TrunkLine>;
    readonly topDivider: boolean;
  }> = [];

  const flushCard = () => {
    if (pendingCardRows.length === 0) return;
    const gapBefore = items.length > 0 || startWithGap;
    const lastIndex = pendingCardRows.length - 1;
    for (let i = 0; i < pendingCardRows.length; i += 1) {
      const entry = pendingCardRows[i]!;
      items.push({
        kind: "agent",
        key: entry.row.key,
        row: entry.row,
        level: entry.level,
        branch: entry.branch,
        stem: entry.stem,
        trunkLines: entry.trunkLines,
        firstInCard: i === 0,
        lastInCard: i === lastIndex,
        topDivider: entry.topDivider,
        gapBefore: i === 0 && gapBefore,
      });
    }
    pendingCardRows = [];
  };

  const pushSubtree = (
    node: AgentNode,
    level: number,
    branch: TreeRowProps["branch"],
    trunkLines: ReadonlyArray<TrunkLine>,
    isRootSiblingAfterFirst: boolean,
  ) => {
    const stem =
      node.children.length === 0
        ? null
        : { active: node.children.some((child) => child.row.subtreeActive) };
    pendingCardRows.push({
      row: node.row,
      level,
      branch,
      stem,
      trunkLines,
      topDivider: isRootSiblingAfterFirst,
    });
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i]!;
      const next = node.children[i + 1];
      const childLevel = level + 1;
      const childTrunks =
        next !== undefined
          ? [...trunkLines, { level: childLevel, active: next.row.subtreeActive }]
          : trunkLines;
      pushSubtree(
        child,
        childLevel,
        { last: next === undefined, active: child.row.subtreeActive },
        childTrunks,
        false,
      );
    }
  };

  const roots = nestAgentRows(rows);
  for (const node of roots) {
    const { workflowGroup, subagent, rawSubagent } = node.row;
    if (workflowGroup === null || subagent === null) {
      pushSubtree(node, 0, null, [], pendingCardRows.length > 0);
      continue;
    }
    flushCard();
    items.push({
      kind: "workflow",
      key: node.row.key,
      row: node.row,
      group: workflowGroup,
      subagent: rawSubagent ?? subagent,
      gapBefore: items.length > 0 || startWithGap,
    });
    for (const child of node.children) {
      pushSubtree(child, 0, null, [], pendingCardRows.length > 0);
    }
  }
  flushCard();
  return items;
}

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

type ThreadAgentsSheetProps = StaticScreenProps<AgentsTarget> & {
  readonly presentation?: "sheet" | "inspector";
};

const EMPTY_SUBAGENTS_SOURCE_ATOM = Atom.make<Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "subagents"
> | null>(null).pipe(Atom.withLabel("mobile-thread-subagents-source:empty"));
const EMPTY_DESCENDANT_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>(
  [],
).pipe(Atom.withLabel("mobile-thread-descendant-subagents:empty"));
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("mobile-thread-running-subagents:empty"),
);
const NO_FAMILY_READ_ATOM = Atom.make(AsyncResult.initial());
const NO_FAMILY_MOUNT_ATOM = Atom.make(null).pipe(
  Atom.withLabel("mobile-thread-family-mount:empty"),
);

function useMountThreadFamily(target: AgentsTarget | null, scope: "badge" | "sheet"): void {
  useAtomMount(
    target === null
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(target.environmentId, target.threadId, scope),
  );
}

/** This turn's agents, without the archived children the agents sheet leaves out. */
export function useThreadTurnSubagents(target: AgentsTarget | null): ThreadTurnSubagents | null {
  const familySettled = useAtomValue(
    target === null
      ? NO_FAMILY_READ_ATOM
      : threadFamilies.familyAtom(target.environmentId, target.threadId),
    (result) => threadFamilyRead(result) === "settled",
  );
  const subagentsSource = useAtomValue(
    target === null
      ? EMPTY_SUBAGENTS_SOURCE_ATOM
      : environmentThreadDetails.subagentsSourceAtom(target),
  );
  const descendantShells = useAtomValue(
    target === null
      ? EMPTY_DESCENDANT_SUBAGENTS_ATOM
      : environmentThreadShells.descendantSubagentsAtom(target),
  );
  if (subagentsSource === null) return null;
  return deriveThreadTurnSubagents(subagentsSource, {
    shells: descendantShells,
    childShellsComplete: familySettled,
  });
}

export function useThreadHasSubagents(target: AgentsTarget | null): boolean {
  useMountThreadFamily(target, "badge");
  const familySettled = useAtomValue(
    target === null
      ? NO_FAMILY_READ_ATOM
      : threadFamilies.familyAtom(target.environmentId, target.threadId),
    (result) => threadFamilyRead(result) === "settled",
  );
  const subagentsSource = useAtomValue(
    target === null
      ? EMPTY_SUBAGENTS_SOURCE_ATOM
      : environmentThreadDetails.subagentsSourceAtom(target),
  );
  const descendantShells = useAtomValue(
    target === null
      ? EMPTY_DESCENDANT_SUBAGENTS_ATOM
      : environmentThreadShells.descendantSubagentsAtom(target),
  );
  const hasRunningSubagent = useAtomValue(
    target === null
      ? EMPTY_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(target),
    (shell) => (shell?.runningSubagentCount ?? 0) > 0,
  );
  const leadWorkers = useAtomValue(leadWorkersAtom(target));
  if (target === null) return false;
  if (hasRunningSubagent || leadWorkers.hasSupervisedEdges || leadWorkers.totalCount > 0) {
    return true;
  }
  return hasAnyThreadSubagents({
    currentThreadId: target.threadId,
    projection: subagentsSource,
    shells: descendantShells,
    childShellsComplete: familySettled,
  });
}

function mobileWorkerHealthDotClass(health: LeadWorkerHealth): string {
  switch (health) {
    case "needs-user":
      return "bg-info";
    case "working":
      return "bg-foreground";
    case "waiting":
      return "bg-warning";
    case "failed":
      return "bg-danger";
    case "done":
      return "bg-success";
    case "stopped":
      return "bg-foreground-muted";
  }
}

function LeadWorkersGroupsList(props: {
  readonly environmentId: EnvironmentId;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly groups: ReadonlyArray<LeadWorkerGroupBucket>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly projectsByKey: ReadonlyMap<string, string>;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
  readonly rowAction: (row: LeadWorkerRow) => LeadSupervisionMenuItem | null;
  readonly onRowAction: (action: LeadSupervisionMenuItem) => void;
}) {
  const m = useMessages();
  const showHost = props.environmentLabels.size > 1;
  type GroupListItem =
    | {
        readonly kind: "header";
        readonly key: string;
        readonly label: string;
        readonly count: number;
      }
    | { readonly kind: "row"; readonly key: string; readonly row: LeadWorkerRow };
  const items: GroupListItem[] = [];
  for (const bucket of props.groups) {
    items.push({
      kind: "header",
      key: `header:${bucket.health}`,
      label: bucket.label,
      count: bucket.rows.length,
    });
    for (const row of bucket.rows) {
      items.push({ kind: "row", key: row.key, row });
    }
  }
  return (
    <View className="mb-3">
      {items.map((item) => {
        if (item.kind === "header") {
          return (
            <View key={item.key} className="mt-3 mb-1 flex-row items-center justify-between px-1">
              <Text className="font-t3-medium text-xs text-foreground-muted">{item.label}</Text>
              <Text className="text-xs text-foreground-muted">{String(item.count)}</Text>
            </View>
          );
        }
        const { row } = item;
        const host =
          showHost && row.ref !== null
            ? (props.environmentLabels.get(row.ref.environmentId) ?? null)
            : null;
        const project =
          row.ref !== null && row.projectId !== null
            ? (props.projectsByKey.get(`${row.ref.environmentId}:${row.projectId}`) ?? null)
            : null;
        const metaParts = leadWorkerRowDetails(row, { host, project }, m);
        const action = props.rowAction(row);
        return (
          <View
            key={item.key}
            className="mb-1.5 flex-row items-center gap-2 rounded-xl border border-border bg-grouped-card px-3 py-2.5"
            style={row.depth > 0 ? { marginLeft: Math.min(row.depth, 4) * 14 } : undefined}
          >
            <Pressable
              className="min-w-0 flex-1 flex-row items-center gap-2.5"
              onPress={() => {
                if (row.remoteChild !== null) {
                  const resolved = subagentThreadTarget(
                    { childThreadId: null, remoteChild: row.remoteChild },
                    props.environmentId,
                    props.reach.ownConnection,
                    props.reach.isLinked,
                  );
                  if (resolved !== null) {
                    props.onOpen(resolved, row.title);
                    return;
                  }
                }
                if (row.ref !== null) props.onOpen(row.ref, row.title);
              }}
            >
              <View
                className={cn("h-2 w-2 rounded-full", mobileWorkerHealthDotClass(row.health))}
              />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                  {row.title}
                </Text>
                <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                  {metaParts.join(" · ")}
                </Text>
              </View>
            </Pressable>
            {action === null ? null : (
              <Button
                label={action.label}
                tone="text"
                size="compact"
                disabled={action.disabled}
                accessibilityHint={action.detail}
                onPress={() => props.onRowAction(action)}
              />
            )}
          </View>
        );
      })}
    </View>
  );
}

export function ThreadAgentsSheet(props: ThreadAgentsSheetProps) {
  const target = props.route.params;
  const isInspector = props.presentation === "inspector";
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const closeInspectorSheet = use(InspectorSheetContext);
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();
  const { confirmDeleteThread } = useThreadListActions();

  useMountThreadFamily(target, "sheet");
  const familyReadState = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(target.environmentId, target.threadId)),
  );

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(target));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(target));
  const parentShell = useQuietThreadShell(target)?.source ?? null;
  const serverConfig = useEnvironmentServerConfig(target.environmentId);
  const allProjects = useProjects();
  const environmentLabels = useSavedEnvironmentLabels();
  const leadSnapshot = useAtomValue(leadSupervision.mergedSnapshotAtom);
  const mirrorLinks = useAtomValue(leadSupervision.mirrorLinksAtom);
  const freshnessByEnvironment = useAtomValue(leadSupervision.freshnessByEnvironmentAtom);
  const allShells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const hiddenThreadKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const leadPendingCards = useAtomValue(leadPendingCardsAtom(target));
  const supervisionAccess = useAtomValue(leadSupervisionControls.accessAtom(target.environmentId));

  const providerLookup = buildSubagentProviderLookup(serverConfig);
  const projectsById = new Map<ProjectId, OrchestrationProjectShell>();
  for (const project of allProjects) {
    if (project.environmentId === target.environmentId) {
      projectsById.set(project.id, project);
    }
  }
  const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  if (parentShell !== null) shellsById.set(parentShell.id, parentShell);
  for (const shell of descendantShells) {
    shellsById.set(shell.id, shell);
  }

  const overview = deriveThreadSubagentsOverview({
    currentThreadId: target.threadId,
    projection: subagentsSource,
    shells: descendantShells,
    childShellsComplete: familyReadState === "settled",
    resolve: messages,
  });

  const shellsByKey = new Map<string, (typeof allShells)[number]>();
  for (const shell of allShells) {
    shellsByKey.set(threadKey({ environmentId: shell.environmentId, threadId: shell.id }), shell);
  }
  const projectsByKey = new Map<string, string>();
  for (const project of allProjects) {
    projectsByKey.set(`${project.environmentId}:${project.id}`, project.title);
  }
  const pendingCountByThreadKey = new Map<string, number>();
  for (const card of leadPendingCards) {
    const cardKey = threadKey({
      environmentId: card.target.environmentId,
      threadId: card.target.threadId,
    });
    pendingCountByThreadKey.set(cardKey, (pendingCountByThreadKey.get(cardKey) ?? 0) + 1);
  }
  const leadWorkers = deriveLeadWorkersProjection({
    currentRef: target,
    snapshot: leadSnapshot,
    shellsByKey,
    nativeRows: overview.rows,
    includeNativeRows: false,
    freshnessByEnvironment,
    pendingCountByThreadKey,
    hiddenThreadKeys,
    mirrorLinks,
    resolve: messages,
  });
  const reachSubagents = [
    ...overview.rows.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
    ...[...overview.workflowMemberDescendants.values()].flatMap((descendants) =>
      descendants.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
    ),
  ];
  const reach = useLinkedThreadReach(target.environmentId, reachSubagents);
  const hasLiveAgent = overview.liveCount > 0;

  const openChildThread = (child: SubagentThreadTarget, title: string | null = null) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      if (closeInspectorSheet !== null) {
        closeInspectorSheet(() =>
          openLinkedRead(child, child.linked!, title, {
            source: target,
            replace: false,
            fromAgents: true,
          }),
        );
        return;
      }
      openLinkedRead(child, child.linked, title, {
        source: target,
        replace: !isInspector,
        fromAgents: true,
      });
      return;
    }
    if (
      closeInspectorSheet === null &&
      openInspector(target, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
        fromAgents: true,
      })
    ) {
      return;
    }
    if (closeInspectorSheet !== null) {
      closeInspectorSheet(() =>
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: child.environmentId,
            threadId: child.threadId,
          }),
        ),
      );
      return;
    }
    // Replace a standalone leaf sheet so the child enters the stack cleanly; push if an inspector fell back mid-resize.
    navigation.dispatch(
      (isInspector ? StackActions.push : StackActions.replace)("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };

  const [selectedPhaseByWorkflow, setSelectedPhaseByWorkflow] = useState<
    Readonly<Record<string, string | null>>
  >({});

  const tree: AgentTreeContext = {
    environmentId: target.environmentId,
    showAccess: isProjectOrchestrator(serverConfig, target.threadId),
    reach,
    tickSeconds: hasLiveAgent,
    providerLookup,
    parentShell,
    shellsById,
    projectsById,
    onOpen: openChildThread,
    onDelete: (child) => confirmDeleteThread(scopeThreadShell(target.environmentId, child)),
  };

  const listItems: AgentsListItem[] = flattenOverviewToListItems(overview.rows, false);

  const supervision = {
    lead: leadWorkers.leadBinding,
    snapshot: leadSnapshot,
    access: supervisionAccess,
    threads: leadSupervisionControls.threads,
    resolve: messages,
  };
  const runSupervision = (action: LeadSupervisionMenuItem) =>
    void leadSupervisionControls.perform(action, leadSupervisionSurface(messages));
  // The tree's rows hold no control of their own, so a button asks which subagent.
  const subagentMenus = deriveLeadSubagentMenus({
    ...supervision,
    subagents: overview.rows.flatMap((row) =>
      row.childThreadId === null
        ? []
        : [
            {
              ref: { environmentId: target.environmentId, threadId: row.childThreadId },
              title: row.childShell?.title ?? row.subagent?.title ?? row.childThreadId,
            },
          ],
    ),
  });
  const supervisedHeader =
    leadWorkers.hasSupervisedEdges || subagentMenus.length > 0 ? (
      <>
        {leadWorkers.hasSupervisedEdges ? (
          <LeadWorkersGroupsList
            environmentId={target.environmentId}
            reach={reach}
            groups={leadWorkers.groups}
            environmentLabels={environmentLabels}
            projectsByKey={projectsByKey}
            onOpen={openChildThread}
            rowAction={(row) => deriveLeadWorkerRowAction({ ...supervision, row })}
            onRowAction={runSupervision}
          />
        ) : null}
        {subagentMenus.length === 0 ? null : (
          <View className="mb-3 flex-row flex-wrap items-start gap-2">
            {subagentMenus.map((menu) => (
              <Button
                key={menu.id}
                label={menu.label}
                tone="secondary"
                size="compact"
                disabled={menu.disabled}
                onPress={() => runSupervision(menu)}
              />
            ))}
          </View>
        )}
      </>
    ) : undefined;

  const content = (
    <LegendList
      renderScrollComponent={NativeScrollView}
      nestedScrollEnabled
      data={listItems}
      ListHeaderComponent={supervisedHeader}
      ListEmptyComponent={
        leadWorkers.hasSupervisedEdges ? null : (
          <Text className="pt-6 text-center text-sm text-foreground-muted">
            <T>No agents yet</T>
          </Text>
        )
      }
      extraData={{ tree, selectedPhaseByWorkflow }}
      keyExtractor={(item) => item.key}
      estimatedItemSize={76}
      recycleItems
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: 8,
        paddingBottom: Math.max(insets.bottom, 16) + 8,
      }}
      renderItem={({ item }) => {
        if (item.kind === "workflow") {
          return (
            <View style={item.gapBefore ? { marginTop: 16 } : undefined}>
              <ThreadWorkflowGroup
                key={item.key}
                environmentId={target.environmentId}
                subagent={item.subagent}
                group={item.group}
                selectedPhase={selectedPhaseByWorkflow[item.key] ?? null}
                onSelectPhase={(phase) =>
                  setSelectedPhaseByWorkflow((current) => ({ ...current, [item.key]: phase }))
                }
                memberDescendants={overview.workflowMemberDescendants}
                renderDescendants={(rows) => (
                  <AgentBranches nodes={nestAgentRows(rows)} level={1} tree={tree} />
                )}
                onOpen={(threadId) =>
                  openChildThread({ environmentId: target.environmentId, threadId })
                }
              />
            </View>
          );
        }
        return (
          <View
            className="overflow-hidden border-continuous border-border bg-grouped-card"
            style={{
              marginTop: item.gapBefore ? 16 : 0,
              borderTopLeftRadius: item.firstInCard ? CARD_RADIUS : 0,
              borderTopRightRadius: item.firstInCard ? CARD_RADIUS : 0,
              borderBottomLeftRadius: item.lastInCard ? CARD_RADIUS : 0,
              borderBottomRightRadius: item.lastInCard ? CARD_RADIUS : 0,
              borderTopWidth: item.topDivider ? StyleSheet.hairlineWidth : 0,
            }}
          >
            <AgentRow
              row={item.row}
              level={item.level}
              branch={item.branch}
              stem={item.stem}
              trunkLines={item.trunkLines}
              tree={tree}
            />
          </View>
        );
      }}
    />
  );

  const count = overview.liveCount;
  const subtitle = hasLiveAgent
    ? gt`${plural({ count }, { one: part`${{ count }} running`, other: part`${{ count }} running` })}`
    : undefined;

  if (isInspector) {
    return (
      <SheetPane surface="screen">
        <AppBar title={gt`Agents`} subtitle={subtitle} />
        <ScreenContent insetHorizontal>{content}</ScreenContent>
      </SheetPane>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Agents`} subtitle={subtitle} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

type AgentTreeContext = {
  readonly environmentId: EnvironmentId;
  readonly showAccess: boolean;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly tickSeconds: boolean;
  readonly providerLookup: SubagentProviderLookup;
  readonly parentShell: OrchestrationV2ThreadShell | null;
  readonly shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly projectsById: ReadonlyMap<ProjectId, OrchestrationProjectShell>;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
  readonly onDelete: (child: OrchestrationV2ThreadShell) => void;
};

function AgentSubtree(props: {
  readonly node: AgentNode;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly tree: AgentTreeContext;
}) {
  const { node, tree } = props;
  return (
    <>
      <AgentRow
        row={node.row}
        level={props.level}
        branch={props.branch}
        stem={
          node.children.length === 0
            ? null
            : { active: node.children.some((child) => child.row.subtreeActive) }
        }
        tree={tree}
      />
      <AgentBranches nodes={node.children} level={props.level + 1} tree={tree} />
    </>
  );
}

function AgentBranches(props: {
  readonly nodes: ReadonlyArray<AgentNode>;
  readonly level: number;
  readonly tree: AgentTreeContext;
}) {
  return props.nodes.map((child, index) => {
    const next = props.nodes[index + 1];
    return (
      <TreeBranch
        key={child.row.key}
        level={props.level}
        continues={next !== undefined}
        active={next?.row.subtreeActive ?? false}
      >
        <AgentSubtree
          node={child}
          level={props.level}
          branch={{ last: next === undefined, active: child.row.subtreeActive }}
          tree={props.tree}
        />
      </TreeBranch>
    );
  });
}

function AgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly trunkLines?: ReadonlyArray<TrunkLine>;
  readonly tree: AgentTreeContext;
}) {
  if (props.row.stopTarget !== null) {
    return <StoppableAgentRow key={props.row.key} {...props} />;
  }
  return <AgentRowBody {...props} stop={null} />;
}

function StoppableAgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly trunkLines?: ReadonlyArray<TrunkLine>;
  readonly tree: AgentTreeContext;
}) {
  const { row, tree } = props;
  const stop = useSubagentStop({
    environmentId: tree.environmentId,
    subagent: row.rawSubagent ?? row.subagent,
    childThreadId: row.childThreadId,
    childShell: row.childShell,
    active: row.active,
    stopTarget: row.stopTarget,
  });
  return <AgentRowBody {...props} stop={stop} />;
}

function AgentRowBody(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly trunkLines?: ReadonlyArray<TrunkLine>;
  readonly tree: AgentTreeContext;
  readonly stop: TreeRowStop | null;
}) {
  const { row, tree } = props;
  const gt = useGT();
  const messages = useMessages();
  const { childShell } = row;
  const displaySubagent =
    row.subagent ??
    (row.childShell !== null
      ? {
          threadId: row.parentThreadId,
          childThreadId: row.childThreadId,
          model: row.childShell.modelSelection.model,
          modelSelection: row.childShell.modelSelection,
          providerInstanceId: row.childShell.providerInstanceId,
          title: row.childShell.title || null,
          prompt: "",
          status: row.status,
          result: null,
        }
      : null);
  if (displaySubagent === null) return null;

  const target: SubagentThreadTarget | null =
    row.subagent !== null
      ? subagentThreadTarget(
          row.subagent,
          tree.environmentId,
          tree.reach.ownConnection,
          tree.reach.isLinked,
        )
      : row.childThreadId !== null
        ? { environmentId: tree.environmentId, threadId: row.childThreadId }
        : null;
  const presentation = resolveSubagentRowPresentation(displaySubagent, target !== null, messages);

  return (
    <TreeRow
      level={props.level}
      branch={props.branch}
      stem={props.stem}
      trunkLines={props.trunkLines}
      leading={<SubagentStatusDot tone={presentation.tone} placement="sheet" halo />}
      title={presentation.title}
      meta={
        <>
          <Text
            textRole="label"
            className={cn("shrink-0 font-t3-medium", SUBAGENT_TONE_TEXT_CLASS[presentation.tone])}
          >
            {presentation.statusLabel}
          </Text>
          {tree.showAccess && childShell !== null ? (
            <>
              <MetaSeparator />
              <Text textRole="label" numberOfLines={1} className="shrink text-foreground-muted">
                {orchestratorAccessLabel(childShell.runtimeMode, messages)}
              </Text>
            </>
          ) : null}
          <AgentElapsed
            environmentId={tree.environmentId}
            row={row}
            tickSeconds={tree.tickSeconds}
          />
          {presentation.runsOn !== null ? (
            <>
              <MetaSeparator />
              <Text textRole="label" numberOfLines={1} className="shrink text-foreground-muted">
                <T>
                  on <Var>{presentation.runsOn}</Var>
                </T>
              </Text>
            </>
          ) : null}
          <MetaSeparator />
          <SubagentMetadataSegments
            environmentId={tree.environmentId}
            subagent={displaySubagent}
            hoisted={{
              providerLookup: tree.providerLookup,
              parentShell: tree.shellsById.get(row.parentThreadId) ?? tree.parentShell,
              childShell: row.childShell,
              projectsById: tree.projectsById,
            }}
          />
        </>
      }
      footer={
        presentation.detail ? (
          <Text
            textRole="label"
            numberOfLines={3}
            className={cn(
              "text-foreground-muted",
              presentation.tone === "failed" && SUBAGENT_TONE_TEXT_CLASS.failed,
            )}
          >
            {presentation.detail}
          </Text>
        ) : null
      }
      onPress={target === null ? undefined : () => tree.onOpen(target, displaySubagent.title)}
      accessibilityHint={
        target === null
          ? gt`Provider-managed agent. Its work appears in the transcript.`
          : target.linked === undefined
            ? gt`Opens this agent's thread`
            : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
      }
      stop={props.stop}
      onDelete={
        childShell === null || row.subtreeActive
          ? null
          : {
              label: gt({ context: "verb, thread action" })`Delete`,
              onPress: () => tree.onDelete(childShell),
            }
      }
    />
  );
}

function AgentElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
  readonly tickSeconds: boolean;
}) {
  if (isOrchestrationV2WorkActive(props.row.status)) {
    return (
      <LiveAgentElapsed
        environmentId={props.environmentId}
        row={props.row}
        tickSeconds={props.tickSeconds}
      />
    );
  }
  return <SettledAgentElapsed row={props.row} />;
}

function SettledAgentElapsed(props: {
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
}) {
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: props.row.status,
      startedAt: props.row.startedAt === null ? null : DateTime.formatIso(props.row.startedAt),
      completedAt:
        props.row.completedAt === null ? null : DateTime.formatIso(props.row.completedAt),
    },
    0,
  );
  if (elapsedMs === null || elapsedMs === 0) return null;
  return (
    <>
      <MetaSeparator />
      <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
        {formatDuration(elapsedMs, messages)}
      </Text>
    </>
  );
}

function LiveAgentElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.environmentId, props.row, props.tickSeconds);
  return elapsed === null ? null : (
    <>
      <MetaSeparator />
      <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
        {elapsed}
      </Text>
    </>
  );
}

export function useSubagentElapsed(
  environmentId: EnvironmentId,
  timing: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(timing.status);
  const nowMs = useVisibleElapsedClock(
    environmentId,
    tickSeconds && running && timing.startedAt ? DateTime.toEpochMillis(timing.startedAt) : null,
  );
  const messages = useMessages();
  const locale = useFormattingLocale();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: timing.status,
      startedAt: timing.startedAt === null ? null : DateTime.formatIso(timing.startedAt),
      completedAt: timing.completedAt === null ? null : DateTime.formatIso(timing.completedAt),
    },
    nowMs,
  );
  if (elapsedMs === null || (!running && elapsedMs === 0)) return null;
  return running
    ? formatLiveDuration(elapsedMs, messages, locale)
    : formatDuration(elapsedMs, messages);
}
