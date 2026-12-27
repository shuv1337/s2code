import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isOrchestratorStatusDismissed,
  ORCHESTRATOR_SLASH_COMMANDS,
  orchestratorAccessSummary,
  orchestratorCommandsHint,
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
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import {
  ORCHESTRATOR_DEFAULT_RUBRIC,
  ORCHESTRATOR_RUBRIC_CRITERIA,
  type OrchestratorTrial,
  type OrchestratorWeightsSnapshot,
} from "@t3tools/contracts/orchestratorWeights";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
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
import { orchestratorComparisonDraft } from "./orchestratorComparisonDraft.ts";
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
})`Default rubric`;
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

function sameWeightsRead(left: WeightsRead, right: WeightsRead): boolean {
  if (left.status !== right.status) return false;
  if (left.status === "error" && right.status === "error") return left.message === right.message;
  if (left.status === "ready" && right.status === "ready") return left.snapshot === right.snapshot;
  return true;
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

/**
 * Puts the comparison draft in the Orchestrator composer. Text already there stays, and the prompt
 * follows on a new paragraph. Nothing is sent.
 */
export function draftOrchestratorComparison(environmentId: EnvironmentId): void {
  const threadId = projectOrchestratorThreadId(environmentId);
  const next = orchestratorComparisonDraft(readComposerDraft(`${environmentId}:${threadId}`).text);
  if (next === null) return;
  queueComposerDraft({ environmentId, threadId }, next);
}

function revealOrchestratorDraft(
  navigation: StackNavigationProp<DetailRoutes>,
  environmentId: EnvironmentId,
): void {
  draftOrchestratorComparison(environmentId);
  const threadId = projectOrchestratorThreadId(environmentId);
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
}

/** Latest fresh-context run, or `"start"` before the thread projection has one. */
function useOrchestratorSession(environmentId: EnvironmentId, threadId: ThreadId): string {
  const threadRef = useMemo(() => ({ environmentId, threadId }), [environmentId, threadId]);
  return useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef), (thread) =>
    orchestratorSessionMarker(thread?.projection.runs ?? []),
  );
}

/** The composer's pick wins; the stored thread mode is the fallback. No mode yet stays unknown. */
function useOrchestratorRuntimeMode(environmentId: EnvironmentId): RuntimeMode | null {
  const threadRef = useMemo(
    () => ({ environmentId, threadId: projectOrchestratorThreadId(environmentId) }),
    [environmentId],
  );
  const picked = useAtomValue(composerSettingsAtom(threadRef), (settings) => settings.runtimeMode);
  const stored = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(threadRef),
    (shell) => shell?.runtimeMode,
  );
  return picked ?? stored ?? null;
}

/**
 * Subscribes to measured weights only while mounted. Callers mount this while the card or sheet
 * is on screen, so a blurred thread drops the stream (`idleTtlMs: 0`).
 */
function OrchestratorWeightsLive(props: {
  readonly environmentId: EnvironmentId;
  readonly onRead: (read: WeightsRead) => void;
}) {
  const m = useMessages();
  const result = useAtomValue(
    serverEnvironment.orchestratorWeights({ environmentId: props.environmentId, input: {} }),
  );
  const { onRead } = props;
  useEffect(() => {
    onRead(readOrchestratorWeights(result, m));
  }, [onRead, result, m]);
  return null;
}

function useHeldOrchestratorWeights(
  environmentId: EnvironmentId,
  visible: boolean,
): { readonly read: WeightsRead; readonly reader: ReactNode } {
  const [read, setRead] = useState<WeightsRead>({ status: "loading" });
  const onRead = useCallback((next: WeightsRead) => {
    setRead((current) => {
      // A remounted subscription starts empty. Keep the last snapshot until the next one arrives.
      if (next.status === "loading" && current.status !== "loading") return current;
      return sameWeightsRead(current, next) ? current : next;
    });
  }, []);
  const reader = visible ? (
    <OrchestratorWeightsLive environmentId={environmentId} onRead={onRead} />
  ) : null;
  return { read, reader };
}

function trialSubtitle(trial: OrchestratorTrial, resolve: MessageResolver): string {
  const scores = ORCHESTRATOR_RUBRIC_CRITERIA.flatMap((criterion) => {
    const score = trial.scores[criterion];
    if (score === undefined) return [];
    return [`${orchestratorCriterionLabel(criterion, resolve)} ${score}`];
  }).join(", ");
  return [trial.task, scores, trial.note ?? ""].filter((part) => part !== "").join("\n");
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

function OrchestratorStatusCardBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
  readonly session: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const mode = useOrchestratorRuntimeMode(props.environmentId);
  const { read, reader } = useHeldOrchestratorWeights(props.environmentId, props.visible);
  const copy = weightsCopy(read, m);
  const unmeasured = read.status === "ready" && read.snapshot.models.length === 0;
  const access = mode === null ? m(CHECKING_ACCESS) : orchestratorAccessSummary(mode, m);
  return (
    <>
      {reader}
      <View
        layout={{ gap: 10, padding: 12, borderWidth: 1 }}
        style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 16 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
              {access}
            </Text>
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
          {unmeasured ? (
            <Button
              label={m(DRAFT_COMPARISON_LABEL)}
              tone="primary"
              compact
              onPress={() => draftOrchestratorComparison(props.environmentId)}
            />
          ) : null}
        </View>
      </View>
    </>
  );
}

/** Orchestrator access, weights, confidence, trials, and the local commands that open this sheet. */
export function OrchestratorStatusScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const focused = useIsFocused();
  const params = useRoute().params as DetailRoutes["OrchestratorStatus"];
  const { environmentId } = params;
  const scrollTo = useMemo(
    () => (params.section === undefined ? null : { key: params.section }),
    [params.section],
  );
  const mode = useOrchestratorRuntimeMode(environmentId);
  const { read, reader } = useHeldOrchestratorWeights(environmentId, focused);
  const canClear = useAtomValue(
    serverEnvironment.clearOrchestratorTrials.permissionAtom(environmentId),
  );
  const [pending, setPending] = useState(false);
  const snapshot = snapshotOf(read);
  const copy = weightsCopy(read, m);
  const unmeasured = snapshot !== null && snapshot.models.length === 0;
  const blocked = blockingMessage(read, m);
  const access = mode === null ? m(CHECKING_ACCESS) : orchestratorAccessSummary(mode, m);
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

  const emptyModels =
    blocked ?? (snapshot !== null && snapshot.models.length === 0 ? m(DRAFT_NEXT_STEP) : null);
  const emptyTrials =
    blocked ?? (snapshot !== null && trials.length === 0 ? m(DRAFT_NEXT_STEP) : null);

  return (
    <>
      {reader}
      <SettingsPage lazy scrollTo={scrollTo}>
        <GroupedSection key="access" title={m(ACCESS_TITLE)}>
          <CopyBlock headline={access} />
        </GroupedSection>
        <View key="weights" layout={{ gap: 16 }}>
          <GroupedSection title={m(WEIGHTS_TITLE)}>
            <CopyBlock headline={copy.headline} detail={copy.detail} />
            {unmeasured ? (
              <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
                <Button
                  label={m(DRAFT_COMPARISON_LABEL)}
                  tone="primary"
                  compact
                  onPress={() => revealOrchestratorDraft(navigation, environmentId)}
                />
              </View>
            ) : null}
            {snapshot === null
              ? null
              : snapshot.models.map((model) => {
                  const confidence = orchestratorConfidenceLabel(model.confidence, m);
                  return (
                    <GroupedRow
                      key={`${model.instanceId}:${model.model}`}
                      title={model.model}
                      subtitle={m(
                        msg`${{ confidence }} confidence. Trials: ${{ trialCount: model.trialCount }}.`,
                      )}
                      subtitleLines={0}
                      detail={String(model.weightedScore)}
                    />
                  );
                })}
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
            snapshot?.models.map((model) => {
              const confidence = orchestratorConfidenceLabel(model.confidence, m);
              return (
                <GroupedRow
                  key={`${model.instanceId}:${model.model}`}
                  title={model.model}
                  subtitle={m(
                    msg`${{ confidence }} confidence. Trials: ${{ trialCount: model.trialCount }}.`,
                  )}
                  subtitleLines={0}
                />
              );
            })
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
                    {canClear ? (
                      <Button
                        label={m(REMOVE_TRIAL)}
                        compact
                        disabled={pending}
                        onPress={() => void clearTrials([trial.id])}
                      />
                    ) : null}
                  </View>
                }
              />
            ))
          ) : (
            <CopyBlock headline={emptyTrials} />
          )}
          {canClear && trials.length > 0 ? (
            <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
              <Button
                label={m(CLEAR_ALL)}
                tone="danger"
                compact
                disabled={pending}
                onPress={() => void clearAll()}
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
    </>
  );
}
