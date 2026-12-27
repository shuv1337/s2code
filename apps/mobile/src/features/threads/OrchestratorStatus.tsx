import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectOrchestrationEnabled } from "@t3tools/client-runtime/state/project-orchestration";
import {
  isOrchestratorStatusDismissed,
  ORCHESTRATOR_SLASH_COMMANDS,
  orchestratorAccessSummary,
  orchestratorCommandsHint,
  orchestratorConfidenceExplanation,
  orchestratorConfidenceLabel,
  orchestratorRubricExplanation,
  orchestratorRubricRows,
  orchestratorSessionMarker,
  orchestratorSlashCommandDescription,
  orchestratorStatusDismissalsAtom,
  orchestratorWeightsDetail,
  orchestratorWeightsHeadline,
  orchestratorWeightsIndicator,
  type OrchestratorSlashCommand,
  withOrchestratorStatusDismissed,
} from "@t3tools/client-runtime/state/orchestrator-weights";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import {
  ORCHESTRATOR_DEFAULT_RUBRIC,
  type OrchestratorClearTrialsInput,
  type OrchestratorModelWeight,
  type OrchestratorWeightsSnapshot,
} from "@t3tools/contracts/orchestratorWeights";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useAppForeground } from "../../lib/appState";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useQuietThreadShellSelector } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { isFreshSessionPending } from "../../state/use-composer-drafts";
import { useThreadStructureValue } from "../../state/use-thread-detail";

const STATUS_TITLE = msg("Orchestrator status");
const WEIGHTS_RETRY_HINT = msg(
  "Check the environment’s connection and server version, then try again.",
);

function useOrchestratorWeights(environmentId: EnvironmentId) {
  const phase = useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId));
  const atom = serverEnvironment.orchestratorWeights({ environmentId, input: {} });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  let snapshot: OrchestratorWeightsSnapshot | null | undefined;
  if (phase === "offline" || phase === "error" || phase === "unsupported") {
    snapshot = null;
  } else if (AsyncResult.isSuccess(result)) {
    snapshot = result.value;
  } else if (AsyncResult.isFailure(result) && !result.waiting) {
    snapshot = null;
  }
  return { snapshot, indicator: orchestratorWeightsIndicator(snapshot), refresh };
}

interface StatusCardProps {
  readonly environmentId: EnvironmentId;
  readonly runtimeMode: RuntimeMode;
  readonly onOpenDetails: () => void;
  readonly onDraftComparison: (() => void) | undefined;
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
  const { indicator } = useOrchestratorWeights(props.environmentId);
  const detail =
    indicator.kind === "unavailable"
      ? m(WEIGHTS_RETRY_HINT)
      : orchestratorWeightsDetail(indicator, m);
  return (
    <View className="mx-3 mb-2 gap-1.5 rounded-2xl border border-border bg-screen px-3 pb-2">
      <View className="flex-row items-start gap-1">
        <View className="min-w-0 flex-1 gap-1 pt-2">
          <Text accessibilityRole="header" className="font-t3-bold text-sm">
            {m(STATUS_TITLE)}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {orchestratorAccessSummary(props.runtimeMode, m)}
          </Text>
        </View>
        <IconButton
          icon="xmark"
          tintColorClassName="accent-icon-muted"
          accessibilityLabel={gt`Dismiss Orchestrator status for this session`}
          onPress={props.onDismiss}
        />
      </View>
      <Text className="font-t3-medium text-sm">{orchestratorWeightsHeadline(indicator, m)}</Text>
      {detail ? <Text className="text-xs text-foreground-muted">{detail}</Text> : null}
      <Text className="text-xs text-foreground-muted">{orchestratorCommandsHint(m)}</Text>
      <View className="flex-row flex-wrap gap-2">
        <Button label={gt`Details`} size="compact" onPress={props.onOpenDetails} />
        {indicator.kind === "unmeasured" && props.onDraftComparison ? (
          <Button label={gt`Draft a comparison`} size="compact" onPress={props.onDraftComparison} />
        ) : null}
      </View>
    </View>
  );
}

type StatusRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly section: OrchestratorSlashCommand;
};

export function OrchestratorStatusSheet({ route }: StaticScreenProps<StatusRouteParams>) {
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, section } = route.params;
  const config = useEnvironmentServerConfig(environmentId);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={m(STATUS_TITLE)} onClose={() => navigation.goBack()} />
      <ScreenContent>
        {projectOrchestrationEnabled(config) ? (
          focused && foreground ? (
            <StatusSheetBody
              key={`${environmentId}:${section}`}
              environmentId={environmentId}
              section={section}
            />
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

function StatusSheetBody({ environmentId, section }: StatusRouteParams) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const [selected, setSelected] = useState(section);
  const threadRef = scopeThreadRef(environmentId, projectOrchestratorThreadId(environmentId));
  const runtimeMode = useQuietThreadShellSelector(threadRef, (thread) => thread?.runtimeMode);
  const { snapshot, indicator, refresh } = useOrchestratorWeights(environmentId);
  const models = snapshot?.models ?? [];
  const rubric = orchestratorRubricRows(
    { rubric: snapshot?.rubric ?? ORCHESTRATOR_DEFAULT_RUBRIC },
    m,
  );
  const showResults = selected !== "orchestrator";
  return (
    <>
      <SegmentedControl<OrchestratorSlashCommand>
        className="mx-4 mb-2 mt-1"
        role="tab"
        selected={selected}
        onSelect={setSelected}
        options={[
          { value: "orchestrator", label: gt`Overview` },
          { value: "weights", label: gt`Weights` },
          { value: "confidence", label: gt`Confidence` },
        ]}
      />
      <ScrollView
        key={selected}
        className="flex-1"
        nestedScrollEnabled
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 px-4 pt-2"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
      >
        {selected === "orchestrator" ? (
          <StatusSection title={gt`Access`}>
            <Text className="text-sm text-foreground-muted">
              {runtimeMode === undefined
                ? gt`Open the Orchestrator conversation to see its access mode.`
                : orchestratorAccessSummary(runtimeMode, m)}
            </Text>
          </StatusSection>
        ) : null}
        <StatusSection title={orchestratorWeightsHeadline(indicator, m)}>
          {indicator.kind === "unavailable" ? (
            <>
              <Text className="text-sm text-foreground-muted">{m(WEIGHTS_RETRY_HINT)}</Text>
              <Button label={gt`Retry`} size="compact" onPress={refresh} />
            </>
          ) : null}
          {indicator.kind === "unmeasured" ? (
            <Text className="text-sm text-foreground-muted">
              <T>Ask Orchestrator to compare models to record your first trial.</T>
            </Text>
          ) : null}
          {indicator.kind === "measured" && !showResults ? (
            <Text className="text-sm text-foreground-muted">
              {orchestratorWeightsDetail(indicator, m)}
            </Text>
          ) : null}
          {selected === "confidence" ? (
            <Text className="text-sm text-foreground-muted">
              {orchestratorConfidenceExplanation(m)}
            </Text>
          ) : null}
          {showResults &&
            models.map((model) => (
              <ModelWeightRow
                key={JSON.stringify([model.instanceId, model.model])}
                model={model}
                showScore={selected === "weights"}
              />
            ))}
        </StatusSection>
        {selected === "weights" ? (
          <>
            <StatusSection title={gt`Default rubric`}>
              <Text className="text-sm text-foreground-muted">
                {orchestratorRubricExplanation(m)}
              </Text>
              {rubric.map(({ criterion, label, weight }) => (
                <View key={criterion} className="flex-row justify-between gap-3">
                  <Text className="min-w-0 flex-1 text-sm">{label}</Text>
                  <Text className="text-sm tabular-nums text-foreground-muted">{gt`${{ weight }}%`}</Text>
                </View>
              ))}
            </StatusSection>
            {snapshot ? <RecentTrials environmentId={environmentId} snapshot={snapshot} /> : null}
          </>
        ) : null}
        {selected === "orchestrator" ? (
          <StatusSection title={gt`Commands`}>
            {ORCHESTRATOR_SLASH_COMMANDS.map((command) => (
              <View key={command} className="gap-1">
                <Text className="font-mono text-sm">{`/${command}`}</Text>
                <Text className="text-sm text-foreground-muted">
                  {orchestratorSlashCommandDescription(command, m)}
                </Text>
              </View>
            ))}
          </StatusSection>
        ) : null}
      </ScrollView>
    </>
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

function ModelWeightRow({
  model,
  showScore,
}: {
  readonly model: OrchestratorModelWeight;
  readonly showScore: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { trialCount: count } = model;
  const confidence = orchestratorConfidenceLabel(model.confidence, m);
  return (
    <View className="gap-1 border-t border-border py-2">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="min-w-0 flex-1 font-t3-medium text-sm">{model.model}</Text>
        {showScore ? (
          <Text className="font-t3-medium text-sm tabular-nums">{gt`${{ score: model.weightedScore }} / 100`}</Text>
        ) : null}
      </View>
      <Text className="text-xs text-foreground-muted">{model.instanceId}</Text>
      <Text className="text-xs text-foreground-muted">
        {gt`${plural({ count }, { one: part`${{ count }} trial`, other: part`${{ count }} trials` })} · ${{ confidence }} confidence`}
      </Text>
    </View>
  );
}

function RecentTrials({
  environmentId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestratorWeightsSnapshot;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const mayClear = useAtomValue(
    serverEnvironment.clearOrchestratorTrials.permissionAtom(environmentId),
  );
  const clearTrials = useAtomCommand(serverEnvironment.clearOrchestratorTrials, {
    reportFailure: false,
  });
  const clearingRef = useRef(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recordedAtFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const remove = async (input: OrchestratorClearTrialsInput) => {
    if (clearingRef.current) return;
    clearingRef.current = true;
    setClearing(true);
    setError(null);
    try {
      const result = await clearTrials({ environmentId, input });
      if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
        setError(atomCommandFailureMessage(result, m));
      }
    } finally {
      clearingRef.current = false;
      setClearing(false);
    }
  };
  return (
    <StatusSection title={gt`Recent trials`}>
      {snapshot.recentTrials.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>No trials recorded yet.</T>
        </Text>
      ) : null}
      {snapshot.recentTrials.map((trial) => (
        <View key={trial.id} className="flex-row items-center gap-2 border-t border-border py-2">
          <View className="min-w-0 flex-1 gap-1">
            <Text className="font-t3-medium text-sm">{trial.task}</Text>
            <Text className="text-xs text-foreground-muted">{trial.model}</Text>
            <Text className="text-xs text-foreground-muted">
              {recordedAtFormat.format(new Date(trial.recordedAt))}
            </Text>
            {trial.note ? (
              <Text className="text-xs text-foreground-muted">{trial.note}</Text>
            ) : null}
          </View>
          {mayClear ? (
            <IconButton
              icon="trash"
              tintColorClassName="accent-danger-foreground"
              accessibilityLabel={gt`Remove trial for ${{ task: trial.task }}`}
              disabled={clearing}
              onPress={() => void remove({ trialIds: [trial.id] })}
            />
          ) : null}
        </View>
      ))}
      {error ? (
        <Text
          accessibilityRole="alert"
          className="text-sm text-danger-foreground"
        >{gt`Couldn’t remove trials. ${{ error }}`}</Text>
      ) : null}
      {mayClear && snapshot.trialCount > 0 ? (
        <Button
          label={gt`Clear all trials`}
          tone="danger"
          size="compact"
          disabled={clearing}
          onPress={() =>
            void Dialog.confirm({
              title: gt`Clear all Orchestrator trials?`,
              message: gt`This removes all recorded trials and their measured weights from this environment.`,
              confirmText: gt`Clear all trials`,
              destructive: true,
              onConfirm: () => void remove({}),
            })
          }
        />
      ) : null}
    </StatusSection>
  );
}
