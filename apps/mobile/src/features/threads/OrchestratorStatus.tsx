import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLeadStatus,
  leadWorkerHealthLabel,
} from "@t3tools/client-runtime/state/lead-presentation";
import { projectOrchestrationEnabled } from "@t3tools/client-runtime/state/project-orchestration";
import {
  isOrchestratorStatusDismissed,
  orchestratorAccessLabel,
  orchestratorAccessSummary,
  orchestratorWorkersTitle,
  orchestratorPendingAccessNote,
  orchestratorSessionMarker,
  orchestratorStatusDismissalsAtom,
  withOrchestratorStatusDismissed,
} from "@t3tools/client-runtime/state/orchestrator-status";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import { msg, T, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAppForeground } from "../../lib/appState";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useQuietThreadShellSelector } from "../../state/entities";
import { leadWorkersAtom } from "../../state/threads";
import { isFreshSessionPending, useComposerDraftSettings } from "../../state/use-composer-drafts";
import { useThreadStructureValue } from "../../state/use-thread-detail";

const STATUS_TITLE = msg("Orchestrator status");

function useWorkers(environmentId: EnvironmentId) {
  return useAtomValue(
    leadWorkersAtom(scopeThreadRef(environmentId, projectOrchestratorThreadId(environmentId))),
  );
}

/** What project assignments get now, and whether the composer holds a mode the next message applies. */
function AccessSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly className: string;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const threadId = projectOrchestratorThreadId(props.environmentId);
  const stored = useQuietThreadShellSelector(
    scopeThreadRef(props.environmentId, threadId),
    (thread) => thread?.runtimeMode,
  );
  const drafted = useComposerDraftSettings(
    scopedThreadKey(props.environmentId, threadId),
  ).runtimeMode;
  if (stored === undefined) {
    return (
      <Text className={props.className}>
        {gt`Open the Orchestrator conversation to see its access mode.`}
      </Text>
    );
  }
  return (
    <>
      <Text className={props.className}>
        {props.compact ? orchestratorAccessLabel(stored, m) : orchestratorAccessSummary(stored, m)}
      </Text>
      {drafted !== undefined && drafted !== stored ? (
        <Text className={props.className}>{orchestratorPendingAccessNote(drafted, m)}</Text>
      ) : null}
    </>
  );
}

interface StatusCardProps {
  readonly environmentId: EnvironmentId;
  readonly onOpenDetails: () => void;
}

/** Null until the runs are loaded, when the session is unknown. */
const selectSession = (structure: ThreadStructure | null) =>
  structure === null ? null : orchestratorSessionMarker(structure.runs);

export function OrchestratorStatusCard(props: StatusCardProps) {
  const threadId = projectOrchestratorThreadId(props.environmentId);
  const key = scopedThreadKey(props.environmentId, threadId);
  const session = useThreadStructureValue(
    scopeThreadRef(props.environmentId, threadId),
    selectSession,
  );
  const dismissal = useAtomValue(orchestratorStatusDismissalsAtom, (all) => all[key]);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  if (session === null || !focused || !foreground) return null;
  if (isOrchestratorStatusDismissed(dismissal, session)) return null;
  return (
    <VisibleStatusCard
      {...props}
      onDismiss={() =>
        appAtomRegistry.update(orchestratorStatusDismissalsAtom, (dismissals) =>
          withOrchestratorStatusDismissed(dismissals, key, {
            session,
            armed: isFreshSessionPending(key),
          }),
        )
      }
    />
  );
}

function VisibleStatusCard(props: StatusCardProps & { readonly onDismiss: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const workers = useWorkers(props.environmentId);
  const status = workers.hasSupervisedEdges ? deriveLeadStatus(workers, m) : null;
  return (
    <View className="mx-3 mb-2 gap-1.5 rounded-2xl border border-border bg-screen px-3 pb-2">
      <View className="flex-row items-start gap-1">
        <View className="min-w-0 flex-1 gap-1 pt-2">
          <Text accessibilityRole="header" className="font-t3-bold text-sm">
            {m(STATUS_TITLE)}
          </Text>
          {status ? <Text className="text-xs text-foreground-muted">{status.label}</Text> : null}
          <AccessSummary
            compact
            environmentId={props.environmentId}
            className="text-xs text-foreground-muted"
          />
        </View>
        <IconButton
          icon="xmark"
          tintColorClassName="accent-icon-muted"
          accessibilityLabel={gt`Dismiss Orchestrator status for this session`}
          onPress={props.onDismiss}
        />
      </View>
      <View className="flex-row flex-wrap gap-2">
        <Button label={gt`Details`} size="compact" onPress={props.onOpenDetails} />
      </View>
    </View>
  );
}

type StatusRouteParams = {
  readonly environmentId: EnvironmentId;
};

export function OrchestratorStatusSheet({ route }: StaticScreenProps<StatusRouteParams>) {
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId } = route.params;
  const config = useEnvironmentServerConfig(environmentId);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={m(STATUS_TITLE)} onClose={() => navigation.goBack()} />
      <ScreenContent>
        {projectOrchestrationEnabled(config) ? (
          focused && foreground ? (
            <StatusSheetBody environmentId={environmentId} />
          ) : null
        ) : (
          <Text className="px-4 py-4 text-sm text-foreground-muted">
            <T>
              Orchestrator is unavailable. Check the connection and the Project orchestration
              setting for this environment.
            </T>
          </Text>
        )}
      </ScreenContent>
    </View>
  );
}

function StatusSheetBody({ environmentId }: StatusRouteParams) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const workers = useWorkers(environmentId);
  return (
    <ScrollView
      className="flex-1"
      nestedScrollEnabled
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-5 px-4 pt-2"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {workers.hasSupervisedEdges ? (
        <StatusSection title={m(orchestratorWorkersTitle)}>
          {workers.rows.map((row) => (
            <View key={row.key} className="flex-row gap-2">
              <Text className="flex-1 text-sm">{row.title}</Text>
              <Text className="text-sm text-foreground-muted">
                {leadWorkerHealthLabel(row.health, m)}
              </Text>
            </View>
          ))}
        </StatusSection>
      ) : null}
      <StatusSection title={gt`Access`}>
        <AccessSummary environmentId={environmentId} className="text-sm text-foreground-muted" />
      </StatusSection>
    </ScrollView>
  );
}

function StatusSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-2">
      <Text accessibilityRole="header" className="font-t3-bold text-base">
        {title}
      </Text>
      {children}
    </View>
  );
}
