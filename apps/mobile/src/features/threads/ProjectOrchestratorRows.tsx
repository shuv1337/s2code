import { useAtomValue } from "@effect/atom-react";
import { deriveLeadRowSubtitle } from "@t3tools/client-runtime/state/lead-presentation";
import { projectOrchestratorTitle } from "@t3tools/client-runtime/state/project-orchestration";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { leadWorkersAtom } from "../../state/threads";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import type { OpenThread } from "../home/HostPressurePill";
import {
  selectedThreadRowColors,
  THREAD_LIST_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_ROW_DIVIDERS,
  THREAD_LIST_SCREEN_ROW_CONTAINER_STYLE,
  THREAD_LIST_SIDEBAR_ROW_CONTAINER_STYLE,
  THREAD_LIST_SIDEBAR_ROW_STYLE,
} from "./thread-list-row-appearance";
import { useOpenProjectOrchestrator } from "./useOpenProjectOrchestrator";

/** One Orchestrator row per listed machine, above the pins and every other row of a thread list. */
export function ProjectOrchestratorRows(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly pane: "screen" | "sidebar";
  readonly selectedThreadKey: string | null;
  readonly onOpenThread: OpenThread;
}) {
  const environmentLabelsById = useSavedEnvironmentLabels();
  if (props.environmentIds.length === 0) return null;
  return (
    <View>
      {props.environmentIds.map((environmentId) => (
        <ProjectOrchestratorRow
          key={environmentId}
          environmentId={environmentId}
          // Only rows from several environments name theirs.
          environmentLabel={
            environmentLabelsById.size > 1
              ? (environmentLabelsById.get(environmentId) ?? null)
              : null
          }
          pane={props.pane}
          selected={
            props.selectedThreadKey ===
            scopedThreadKey(environmentId, projectOrchestratorThreadId(environmentId))
          }
          onOpenThread={props.onOpenThread}
        />
      ))}
    </View>
  );
}

function ProjectOrchestratorRow(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly pane: "screen" | "sidebar";
  readonly selected: boolean;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const m = useMessages();
  const sidebarPane = props.pane === "sidebar";
  const { selected, environmentId, environmentLabel } = props;
  const openOrchestrator = useOpenProjectOrchestrator(props.onOpenThread);
  const [opening, setOpening] = useState(false);
  const leadWorkers = useAtomValue(
    leadWorkersAtom({ environmentId, threadId: projectOrchestratorThreadId(environmentId) }),
  );
  const leadSubtitle = deriveLeadRowSubtitle(leadWorkers, m);
  const title = m(projectOrchestratorTitle);
  const open = () => {
    setOpening(true);
    void openOrchestrator(environmentId).finally(() => setOpening(false));
  };
  const foreground = selected
    ? selectedThreadRowColors.foregroundClassName
    : sidebarPane
      ? "text-drawer-foreground"
      : "text-foreground";
  const mutedForeground = selected
    ? selectedThreadRowColors.mutedForegroundClassName
    : sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-muted";
  const content = (
    <View className="min-h-9 flex-row items-center gap-3">
      <SymbolView
        name="arrow.triangle.branch"
        size={18}
        tintColorClassName={
          selected
            ? selectedThreadRowColors.mutedIconTintClassName
            : sidebarPane
              ? "accent-drawer-foreground-muted"
              : "accent-foreground-muted"
        }
        type="monochrome"
      />
      <View className="min-w-0 flex-1">
        <Text className={cn("text-base font-t3-medium", foreground)} numberOfLines={1}>
          {title}
        </Text>
        {environmentLabel === null ? null : (
          <Text className={cn("text-xs", mutedForeground)} numberOfLines={1}>
            {environmentLabel}
          </Text>
        )}
        {leadSubtitle === null ? null : (
          <Text
            className={cn(
              "text-xs",
              leadWorkers.needsUserCount > 0 && !selected
                ? "font-t3-medium text-accent-foreground"
                : mutedForeground,
            )}
            numberOfLines={1}
          >
            {leadSubtitle}
          </Text>
        )}
      </View>
      {opening ? <AppActivityIndicator colorClassName="accent-icon-muted" size="small" /> : null}
    </View>
  );
  return (
    <View
      style={
        sidebarPane
          ? THREAD_LIST_SIDEBAR_ROW_CONTAINER_STYLE
          : THREAD_LIST_SCREEN_ROW_CONTAINER_STYLE
      }
    >
      <RowPressable
        accessibilityHint={gt`Opens the thread`}
        accessibilityLabel={environmentLabel === null ? title : `${title}, ${environmentLabel}`}
        accessibilityRole="button"
        accessibilityState={{ selected, busy: opening }}
        className={selected ? "bg-thread-selected" : sidebarPane ? "bg-drawer" : "bg-screen"}
        disabled={opening}
        interactionClassName={sidebarPane ? "bg-thread-hover" : "bg-row-hover"}
        interactionOpacity={selected ? 0 : 1}
        onPress={open}
        style={sidebarPane ? THREAD_LIST_SIDEBAR_ROW_STYLE : undefined}
      >
        {sidebarPane ? (
          content
        ) : (
          <View>
            <View className={THREAD_LIST_ROW_CONTENT_CLASS_NAME}>{content}</View>
            {THREAD_LIST_ROW_DIVIDERS ? <View className="ml-5 h-px bg-border-subtle" /> : null}
          </View>
        )}
      </RowPressable>
    </View>
  );
}
