import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isOrchestratorStatusDismissed,
  ORCHESTRATOR_SLASH_COMMANDS,
  orchestratorAccessSummary,
  orchestratorCommandsHint,
  orchestratorComparisonDraft,
  orchestratorConfidenceExplanation,
  orchestratorConfidenceLabel,
  orchestratorCriterionLabel,
  orchestratorRubricExplanation,
  orchestratorRubricRows,
  orchestratorSessionMarker,
  orchestratorSlashCommandDescription,
  orchestratorStatusDismissalsAtom,
  orchestratorWeightsDetail,
  orchestratorWeightsHeadline,
  orchestratorWeightsIndicator,
} from "@t3tools/client-runtime/state/orchestrator-weights";
import {
  isProjectOrchestrator,
  projectOrchestrationEnabled,
} from "@t3tools/client-runtime/state/project-orchestration";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId, type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATOR_DEFAULT_RUBRIC,
  ORCHESTRATOR_RUBRIC_CRITERIA,
  type OrchestratorModelWeight,
  type OrchestratorTrial,
  type OrchestratorWeightsSnapshot,
} from "@t3tools/contracts/orchestratorWeights";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  readComposerDraft,
  useComposerDraftsReady,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { openProjectOrchestrator } from "../../state/projectOrchestrator.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { isCurrentQueuedRunEdit, useQueuedRunEdit } from "../../state/threadRun.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm, showAlert } from "../../ui/uikit.ts";
import { isUnsupportedServer } from "../../widgets/homeWidgetsRuntime.ts";
import { SettingsPage } from "../settings/controls.tsx";
import { queueComposerDraft } from "./Composer.tsx";
import {
  comparisonDraftAllowed,
  orchestratorComposerSendTarget,
  type OrchestratorComposerTarget,
} from "./orchestratorComposer.logic.ts";
import { dismissOrchestratorStatus } from "./orchestratorStatusDismissal.ts";

export const ORCHESTRATOR_STATUS_TITLE = msg({
  context: "screen title, Orchestrator weights and access",
})`Orchestrator status`;

const DETAILS_LABEL = msg({ context: "button, opens Orchestrator status" })`Details`;
const DRAFT_COMPARISON_LABEL = msg({
  context: "button, fills the Orchestrator composer",
})`Draft a comparison`;
const DISMISS_LABEL = msg({ context: "button, hides the Orchestrator status card" })`Dismiss`;
const ACCESS_TITLE = msg({ context: "Orchestrator status section" })`Access`;
const WEIGHTS_TITLE = msg({ context: "Orchestrator status section" })`Weights`;
const CONFIDENCE_TITLE = msg({ context: "Orchestrator status section" })`Confidence`;
const RECENT_TRIALS_TITLE = msg({ context: "Orchestrator status section" })`Recent trials`;
const COMMANDS_TITLE = msg("Commands");
const DEFAULT_RUBRIC_TITLE = msg({
  context: "Orchestrator scoring rubric, not a measurement",
})`Default scoring rubric`;
const REMOVE_TRIAL = msg({ context: "button, deletes one Orchestrator trial" })`Remove`;
const CLEAR_ALL = msg({ context: "button, deletes recorded Orchestrator trials" })`Clear all`;
const CHECKING_ACCESS = msg("Checking this thread's access…");
const CHECKING_WEIGHTS = msg("Checking model weights…");
const WEIGHTS_FAILED = msg("Model weights could not load.");
const RECONNECT_NEXT_STEP = msg("Check that this environment is connected, then open this again.");
const DRAFT_NEXT_STEP = msg(
  "Draft a comparison in the Orchestrator thread. Nothing runs until you send it.",
);
const COMMANDS_FOOTER = msg("These open this sheet. Nothing is sent.");
const CLEAR_ALL_TITLE = msg("Clear every recorded trial?");
const CLEAR_ALL_MESSAGE = msg(
  "Measured scores on this environment go away. The default rubric stays.",
);
const CLEAR_FAILED = msg("Could not update trials");
const COMPARISON_UNAVAILABLE = msg("Couldn't draft a comparison");
const COMPARISON_BUSY = msg("The composer is busy. Try again once it is ready.");
const ORCHESTRATOR_OFF = msg(
  "Orchestrator is unavailable. Check the connection and the Project orchestration setting for this environment.",
);

type WeightsRead =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly snapshot: OrchestratorWeightsSnapshot };

function readOrchestratorWeights(
  result: AsyncResult.AsyncResult<OrchestratorWeightsSnapshot, unknown> | null,
  resolve: MessageResolver,
): WeightsRead {
  if (result === null || AsyncResult.isInitial(result)) return { status: "loading" };
  if (AsyncResult.isFailure(result)) {
    if (isUnsupportedServer(result.cause)) return { status: "unavailable" };
    return {
      status: "error",
      message: errorDisplayMessage(Cause.squash(result.cause), resolve) ?? resolve(WEIGHTS_FAILED),
    };
  }
  return AsyncResult.isSuccess(result)
    ? { status: "ready", snapshot: result.value }
    : { status: "loading" };
}

/** Headline and detail for the card and the Weights section. A dropped connection is not "update the server". */
function weightsCopy(
  read: WeightsRead,
  resolve: MessageResolver,
): { readonly headline: string; readonly detail: string } {
  if (read.status === "error") {
    return { headline: read.message, detail: resolve(RECONNECT_NEXT_STEP) };
  }
  const indicator = orchestratorWeightsIndicator(
    read.status === "loading" ? undefined : read.status === "unavailable" ? null : read.snapshot,
  );
  return {
    headline: orchestratorWeightsHeadline(indicator, resolve),
    detail: orchestratorWeightsDetail(indicator, resolve),
  };
}

/** Copy while weights are not a snapshot yet. Null once a snapshot has arrived. */
function blockingMessage(read: WeightsRead, resolve: MessageResolver): string | null {
  if (read.status === "loading") return resolve(CHECKING_WEIGHTS);
  if (read.status === "unavailable") {
    return orchestratorWeightsDetail(orchestratorWeightsIndicator(null), resolve);
  }
  if (read.status === "error") return resolve(RECONNECT_NEXT_STEP);
  return null;
}

function snapshotOf(read: WeightsRead): OrchestratorWeightsSnapshot | null {
  return read.status === "ready" ? read.snapshot : null;
}

function orchestratorThreadRef(environmentId: EnvironmentId): ScopedThreadRef {
  return { environmentId, threadId: projectOrchestratorThreadId(environmentId) };
}

/** The composer mode a comparison draft would land in. A question card is not this composer. */
function readComparisonTarget(ref: ScopedThreadRef): OrchestratorComposerTarget {
  const pending = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref));
  return orchestratorComposerSendTarget({
    queuedEdit: !isCurrentQueuedRunEdit(ref, null),
    approvalFeedback: (pending?.approvals.length ?? 0) > 0,
    questionCardOpen: (pending?.userInputs.length ?? 0) > 0,
  });
}

function runtimeModeLabel(mode: RuntimeMode) {
  switch (mode) {
    case "approval-required":
      return msg("Supervised");
    case "auto-accept-edits":
      return msg("Auto-accept edits");
    case "auto":
      return msg("Auto");
    case "full-access":
      return msg("Full access");
  }
}

function pendingAccessNote(mode: RuntimeMode, resolve: MessageResolver): string {
  return resolve(
    msg`Changes to ${{ mode: resolve(runtimeModeLabel(mode)) }} from your next message.`,
  );
}

/**
 * Appends the comparison prompt after the saved draft. Waits until that draft is loaded, and
 * skips the write when the composer is collecting approval feedback or a queued edit.
 * Uses the append path so an in-progress dictation is not cancelled.
 */
async function placeOrchestratorComparisonDraft(ref: ScopedThreadRef): Promise<boolean> {
  await waitForComposerDraftsLoaded();
  const target = readComparisonTarget(ref);
  if (!comparisonDraftAllowed(target, true)) {
    alertComparisonBusy();
    return false;
  }
  const next = orchestratorComparisonDraft(
    readComposerDraft(`${ref.environmentId}:${ref.threadId}`).text,
  );
  if (next === null) return true;
  if (!comparisonDraftAllowed(readComparisonTarget(ref), true)) {
    alertComparisonBusy();
    return false;
  }
  queueComposerDraft(ref, next, "append");
  return true;
}

function alertComparisonBusy(): void {
  void showAlert(m(COMPARISON_UNAVAILABLE), m(COMPARISON_BUSY));
}

/**
 * Opens the Orchestrator, then drafts into the thread the machine returned. Nothing is sent.
 * A failed open is reported by `openProjectOrchestrator` and does not touch the composer.
 */
export function draftOrchestratorComparison(environmentId: EnvironmentId): void {
  void openProjectOrchestrator(environmentId, (threadId) => {
    void placeOrchestratorComparisonDraft({ environmentId, threadId });
  });
}

function revealOrchestratorDraft(
  navigation: StackNavigationProp<DetailRoutes>,
  environmentId: EnvironmentId,
): void {
  void openProjectOrchestrator(environmentId, (threadId) => {
    void placeOrchestratorComparisonDraft({ environmentId, threadId }).then((placed) => {
      if (!placed) return;
      const state = navigation.getState();
      const previous = state.routes[state.index - 1];
      const params = previous?.params as DetailRoutes["Thread"] | undefined;
      if (
        previous?.name === "Thread" &&
        params?.environmentId === environmentId &&
        params.threadId === threadId
      ) {
        navigation.goBack();
        return;
      }
      navigation.replace("Thread", { environmentId, threadId, title: "", subtitle: "" });
    });
  });
}

/** The current provider session marker; see orchestratorSessionMarker. */
function useOrchestratorSession(environmentId: EnvironmentId, threadId: ThreadId): string {
  const threadRef = useMemo(() => ({ environmentId, threadId }), [environmentId, threadId]);
  return useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef), (thread) =>
    orchestratorSessionMarker(thread?.projection.runs ?? []),
  );
}

function useOrchestratorThreadRef(environmentId: EnvironmentId): ScopedThreadRef {
  return useMemo(() => orchestratorThreadRef(environmentId), [environmentId]);
}

type OrchestratorAccess = {
  readonly stored: RuntimeMode | null;
  readonly pending: RuntimeMode | null;
};

/** The thread's stored mode, plus a composer pick that has not been sent yet. */
function useOrchestratorAccess(environmentId: EnvironmentId): OrchestratorAccess {
  const threadRef = useOrchestratorThreadRef(environmentId);
  const picked = useAtomValue(composerSettingsAtom(threadRef), (settings) => settings.runtimeMode);
  const stored = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(threadRef),
    (shell) => shell?.runtimeMode ?? null,
  );
  return {
    stored,
    pending: picked !== undefined && picked !== stored ? picked : null,
  };
}

function useComparisonDraftAllowed(environmentId: EnvironmentId): boolean {
  const threadRef = useOrchestratorThreadRef(environmentId);
  const draftsReady = useComposerDraftsReady();
  const queuedEdit = useQueuedRunEdit(threadRef) !== null;
  const approvalFeedback = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(threadRef),
    (pending) => (pending?.approvals.length ?? 0) > 0,
  );
  const questionCardOpen = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(threadRef),
    (pending) => (pending?.userInputs.length ?? 0) > 0,
  );
  return comparisonDraftAllowed(
    orchestratorComposerSendTarget({ queuedEdit, approvalFeedback, questionCardOpen }),
    draftsReady,
  );
}

/**
 * Subscribes to measured weights only while mounted. Callers mount this while the card or sheet
 * is on screen, in the foreground, and Project orchestration is on, so the stream stops otherwise
 * (`idleTtlMs: 0`). The read is derived here; nothing copies it into state.
 */
function LiveOrchestratorWeights(props: {
  readonly environmentId: EnvironmentId;
  readonly children: (read: WeightsRead) => ReactNode;
}) {
  const resolve = useMessages();
  const result = useAtomValue(
    serverEnvironment.orchestratorWeights({ environmentId: props.environmentId, input: {} }),
  );
  return props.children(readOrchestratorWeights(result, resolve));
}

function trialSubtitle(trial: OrchestratorTrial, resolve: MessageResolver): string {
  const scores = ORCHESTRATOR_RUBRIC_CRITERIA.flatMap((criterion) => {
    const score = trial.scores[criterion];
    if (score === undefined) return [];
    return [`${orchestratorCriterionLabel(criterion, resolve)} ${score}`];
  }).join(", ");
  const instance = resolve(msg`Instance: ${{ instance: trial.instanceId }}`);
  return [instance, trial.task, scores, trial.note ?? ""].filter((part) => part !== "").join("\n");
}

function modelSubtitle(model: OrchestratorModelWeight, resolve: MessageResolver): string {
  const confidence = orchestratorConfidenceLabel(model.confidence, resolve);
  return resolve(
    msg`${{ instance: model.instanceId }}. ${{ confidence }} confidence. Trials: ${{ trialCount: model.trialCount }}.`,
  );
}

/** Stored access is current. A different composer pick applies on the next message. */
function accessCopy(
  access: OrchestratorAccess,
  resolve: MessageResolver,
): { readonly headline: string; readonly detail: string | undefined } {
  return {
    headline:
      access.stored === null
        ? resolve(CHECKING_ACCESS)
        : orchestratorAccessSummary(access.stored, resolve),
    detail: access.pending === null ? undefined : pendingAccessNote(access.pending, resolve),
  };
}

function CopyBlock(props: { readonly headline: string; readonly detail?: string }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 8 }}>
      <Text fontSize={15} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
        {props.headline}
      </Text>
      {props.detail === undefined || props.detail === "" ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
          {props.detail}
        </Text>
      )}
    </View>
  );
}

/**
 * Compact Orchestrator status above the composer. Dismissing hides it for the current provider
 * session. A later `/clear` shows it again. Mounted only for the Orchestrator thread, and only
 * while that screen is the one on top does it listen for weights.
 */
export function OrchestratorStatusCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
}) {
  const dismissals = useAtomValue(orchestratorStatusDismissalsAtom);
  const session = useOrchestratorSession(props.environmentId, props.threadId);
  if (
    isOrchestratorStatusDismissed(dismissals[`${props.environmentId}:${props.threadId}`], session)
  ) {
    return null;
  }
  return <OrchestratorStatusCardBody {...props} session={session} />;
}

function OrchestratorStatusCardView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly session: string;
  readonly read: WeightsRead;
  readonly access: OrchestratorAccess;
  readonly canDraft: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const copy = weightsCopy(props.read, m);
  const accessText = accessCopy(props.access, m);
  const unmeasured = props.read.status === "ready" && props.read.snapshot.models.length === 0;
  return (
    <View
      layout={{ gap: 10, padding: 12, borderWidth: 1 }}
      style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 16 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
            {accessText.headline}
          </Text>
          {accessText.detail === undefined ? null : (
            <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
              {accessText.detail}
            </Text>
          )}
          <Text fontSize={15} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
            {copy.headline}
          </Text>
          {copy.detail === "" ? null : (
            <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
              {copy.detail}
            </Text>
          )}
          <Text fontSize={12} lineHeight={16} color={theme.muted} numberOfLines={0}>
            {orchestratorCommandsHint(m)}
          </Text>
        </View>
        <Pressable
          accessibilityTitle={m(DISMISS_LABEL)}
          onPress={() =>
            dismissOrchestratorStatus(props.environmentId, props.threadId, props.session)
          }
          layout={{
            width: 32,
            height: 32,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="xmark" size={14} color={theme.muted} />
        </Pressable>
      </View>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button
          label={m(DETAILS_LABEL)}
          compact
          onPress={() =>
            navigation.push("OrchestratorStatus", { environmentId: props.environmentId })
          }
        />
        {unmeasured && props.canDraft ? (
          <Button
            label={m(DRAFT_COMPARISON_LABEL)}
            tone="primary"
            compact
            onPress={() => draftOrchestratorComparison(props.environmentId)}
          />
        ) : null}
      </View>
    </View>
  );
}

function OrchestratorStatusCardBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
  readonly session: string;
}) {
  const foreground = useAppForeground();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const access = useOrchestratorAccess(props.environmentId);
  const canDraft = useComparisonDraftAllowed(props.environmentId);
  // Weights stream only while this card is the focused screen, the app is foregrounded, and
  // Project orchestration is still on for this thread. idleTtlMs is 0, so unmounting stops it.
  const orchestrationOn = isProjectOrchestrator(config, props.threadId);
  const live = props.visible && foreground && orchestrationOn;
  const view = (read: WeightsRead) => (
    <OrchestratorStatusCardView
      environmentId={props.environmentId}
      threadId={props.threadId}
      session={props.session}
      read={read}
      access={access}
      canDraft={canDraft}
    />
  );
  return live ? (
    <LiveOrchestratorWeights environmentId={props.environmentId}>{view}</LiveOrchestratorWeights>
  ) : (
    view(orchestrationOn ? { status: "loading" } : { status: "unavailable" })
  );
}

function OrchestratorStatusPage(props: {
  readonly environmentId: EnvironmentId;
  readonly scrollTo: { readonly key: string } | null;
  readonly read: WeightsRead;
  readonly access: OrchestratorAccess;
  readonly canDraft: boolean;
  readonly canClear: boolean;
  readonly clearing: boolean;
  readonly onClearTrials: (trialIds: ReadonlyArray<string>) => void;
  readonly onClearAll: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const snapshot = snapshotOf(props.read);
  const copy = weightsCopy(props.read, m);
  const accessText = accessCopy(props.access, m);
  const unmeasured = snapshot !== null && snapshot.models.length === 0;
  const blocked = blockingMessage(props.read, m);
  const rubric = orchestratorRubricRows(
    { rubric: snapshot?.rubric ?? ORCHESTRATOR_DEFAULT_RUBRIC },
    m,
  );
  const trials = snapshot?.recentTrials ?? [];
  const trialFootnote =
    snapshot !== null && trials.length !== snapshot.trialCount
      ? m(
          msg`Listed: ${{ listed: trials.length }}. Recorded trials: ${{ recorded: snapshot.trialCount }}.`,
        )
      : undefined;
  const emptyModels =
    blocked ?? (snapshot !== null && snapshot.models.length === 0 ? m(DRAFT_NEXT_STEP) : null);
  const emptyTrials =
    blocked ?? (snapshot !== null && trials.length === 0 ? m(DRAFT_NEXT_STEP) : null);

  return (
    <SettingsPage lazy scrollTo={props.scrollTo}>
      <GroupedSection key="access" title={m(ACCESS_TITLE)}>
        <CopyBlock headline={accessText.headline} detail={accessText.detail} />
      </GroupedSection>
      <View key="weights" layout={{ gap: 16 }}>
        <GroupedSection title={m(WEIGHTS_TITLE)}>
          <CopyBlock headline={copy.headline} detail={copy.detail} />
          {unmeasured && props.canDraft ? (
            <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
              <Button
                label={m(DRAFT_COMPARISON_LABEL)}
                tone="primary"
                compact
                onPress={() => revealOrchestratorDraft(navigation, props.environmentId)}
              />
            </View>
          ) : null}
          {snapshot === null
            ? null
            : snapshot.models.map((model) => (
                <GroupedRow
                  key={`${model.instanceId}:${model.model}`}
                  title={model.model}
                  subtitle={modelSubtitle(model, m)}
                  subtitleLines={0}
                  detail={String(model.weightedScore)}
                />
              ))}
        </GroupedSection>
        <GroupedSection title={m(DEFAULT_RUBRIC_TITLE)} footer={orchestratorRubricExplanation(m)}>
          {rubric.map((row) => (
            <GroupedRow
              key={row.criterion}
              title={row.label}
              detail={m(msg`${{ weight: row.weight }}%`)}
            />
          ))}
        </GroupedSection>
      </View>
      <GroupedSection
        key="confidence"
        title={m(CONFIDENCE_TITLE)}
        footer={orchestratorConfidenceExplanation(m)}
      >
        {emptyModels === null ? (
          snapshot?.models.map((model) => (
            <GroupedRow
              key={`${model.instanceId}:${model.model}`}
              title={model.model}
              subtitle={modelSubtitle(model, m)}
              subtitleLines={0}
            />
          ))
        ) : (
          <CopyBlock headline={emptyModels} />
        )}
      </GroupedSection>
      <GroupedSection
        key="trials"
        title={m(RECENT_TRIALS_TITLE)}
        {...(trialFootnote === undefined ? {} : { footer: trialFootnote })}
      >
        {emptyTrials === null ? (
          trials.map((trial) => (
            <GroupedRow
              key={trial.id}
              title={trial.model}
              subtitle={trialSubtitle(trial, m)}
              subtitleLines={0}
              accessory={
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <RelativeTimeText
                    timestamp={trial.recordedAt}
                    fontSize={13}
                    color={theme.muted}
                  />
                  {props.canClear ? (
                    <Button
                      label={m(REMOVE_TRIAL)}
                      compact
                      disabled={props.clearing}
                      onPress={() => props.onClearTrials([trial.id])}
                    />
                  ) : null}
                </View>
              }
            />
          ))
        ) : (
          <CopyBlock headline={emptyTrials} />
        )}
        {props.canClear && trials.length > 0 ? (
          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
            <Button
              label={m(CLEAR_ALL)}
              tone="danger"
              compact
              disabled={props.clearing}
              onPress={props.onClearAll}
            />
          </View>
        ) : null}
      </GroupedSection>
      <GroupedSection key="commands" title={m(COMMANDS_TITLE)} footer={m(COMMANDS_FOOTER)}>
        {ORCHESTRATOR_SLASH_COMMANDS.map((command) => (
          <GroupedRow
            key={command}
            title={`/${command}`}
            subtitle={orchestratorSlashCommandDescription(command, m)}
            subtitleLines={0}
          />
        ))}
      </GroupedSection>
    </SettingsPage>
  );
}

/** Orchestrator access, weights, confidence, trials, and the local commands that open this sheet. */
export function OrchestratorStatusScreen() {
  const m = useMessages();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const params = useRoute().params as DetailRoutes["OrchestratorStatus"];
  const { environmentId } = params;
  const scrollTo = useMemo(
    () => (params.section === undefined ? null : { key: params.section }),
    [params.section],
  );
  const access = useOrchestratorAccess(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canDraft = useComparisonDraftAllowed(environmentId);
  const canClear = useAtomValue(
    serverEnvironment.clearOrchestratorTrials.permissionAtom(environmentId),
  );
  const [pending, setPending] = useState(false);
  const orchestrationOn = projectOrchestrationEnabled(config);

  const clearTrials = async (trialIds?: ReadonlyArray<string>) => {
    if (pending) return;
    setPending(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.clearOrchestratorTrials,
      {
        environmentId,
        input: trialIds === undefined ? {} : { trialIds: [...trialIds] },
      },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    void showAlert(m(CLEAR_FAILED), atomCommandFailureMessage(result, m));
  };

  const clearAll = async () => {
    const confirmed = await confirm({
      title: m(CLEAR_ALL_TITLE),
      message: m(CLEAR_ALL_MESSAGE),
      confirmText: m(CLEAR_ALL),
      destructive: true,
    });
    if (!confirmed) return;
    await clearTrials();
  };

  if (!orchestrationOn) {
    return (
      <SettingsPage lazy scrollTo={scrollTo}>
        <CopyBlock headline={m(ORCHESTRATOR_OFF)} />
      </SettingsPage>
    );
  }

  // Same gate as the card: no weights socket while this sheet is covered or the app is backgrounded.
  const live = focused && foreground;
  const page = (read: WeightsRead) => (
    <OrchestratorStatusPage
      environmentId={environmentId}
      scrollTo={scrollTo}
      read={read}
      access={access}
      canDraft={canDraft}
      canClear={canClear}
      clearing={pending}
      onClearTrials={(trialIds) => void clearTrials(trialIds)}
      onClearAll={() => void clearAll()}
    />
  );
  return live ? (
    <LiveOrchestratorWeights environmentId={environmentId}>{page}</LiveOrchestratorWeights>
  ) : (
    page({ status: "loading" })
  );
}
