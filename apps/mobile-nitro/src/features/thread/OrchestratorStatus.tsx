import { useAtomValue } from "@effect/atom-react";
import {
  deriveLeadStatus,
  leadWorkerHealthLabel,
} from "@t3tools/client-runtime/state/lead-presentation";
import {
  isOrchestratorStatusDismissed,
  orchestratorAccessLabel,
  orchestratorAccessSummary,
  orchestratorWorkersTitle,
  orchestratorPendingAccessNote,
  orchestratorSessionMarker,
  orchestratorStatusDismissalsAtom,
} from "@t3tools/client-runtime/state/orchestrator-status";
import { projectOrchestrationEnabled } from "@t3tools/client-runtime/state/project-orchestration";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId, type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  leadWorkersAtom,
  composerSettingsAtom,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SettingsPage } from "../settings/controls.tsx";
import { dismissOrchestratorStatus } from "./orchestratorStatusDismissal.ts";

export const ORCHESTRATOR_STATUS_TITLE = msg("Orchestrator status");
const DETAILS_LABEL = msg({ context: "button, opens Orchestrator status" })`Details`;
const DISMISS_LABEL = msg({ context: "button, hides the Orchestrator status card" })`Dismiss`;
const ACCESS_TITLE = msg({ context: "Orchestrator status section" })`Access`;
const CHECKING_ACCESS = msg("Checking this thread's access…");
const ORCHESTRATOR_OFF = msg(
  "Orchestrator is unavailable. Check the connection and the Project orchestration setting for this environment.",
);

function orchestratorThreadRef(environmentId: EnvironmentId): ScopedThreadRef {
  return { environmentId, threadId: projectOrchestratorThreadId(environmentId) };
}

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

function accessCopy(
  access: OrchestratorAccess,
  resolve: MessageResolver,
  compact = false,
): { readonly headline: string; readonly detail: string | undefined } {
  return {
    headline:
      access.stored === null
        ? resolve(CHECKING_ACCESS)
        : compact
          ? orchestratorAccessLabel(access.stored, resolve)
          : orchestratorAccessSummary(access.stored, resolve),
    detail:
      access.pending === null ? undefined : orchestratorPendingAccessNote(access.pending, resolve),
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

export function OrchestratorStatusCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const dismissals = useAtomValue(orchestratorStatusDismissalsAtom);
  const session = useOrchestratorSession(props.environmentId, props.threadId);
  if (
    isOrchestratorStatusDismissed(dismissals[`${props.environmentId}:${props.threadId}`], session)
  ) {
    return null;
  }
  return <OrchestratorStatusCardView {...props} session={session} />;
}

function OrchestratorStatusCardView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly session: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const workers = useAtomValue(leadWorkersAtom(useOrchestratorThreadRef(props.environmentId)));
  const status = workers.hasSupervisedEdges ? deriveLeadStatus(workers, m) : null;
  const accessText = accessCopy(useOrchestratorAccess(props.environmentId), m, true);
  return (
    <View
      layout={{ gap: 10, padding: 12, borderWidth: 1 }}
      style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 16 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          {status ? (
            <Text fontSize={15} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {status.label}
            </Text>
          ) : null}
          <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
            {accessText.headline}
          </Text>
          {accessText.detail === undefined ? null : (
            <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
              {accessText.detail}
            </Text>
          )}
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
      </View>
    </View>
  );
}

export function OrchestratorStatusScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as DetailRoutes["OrchestratorStatus"];
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const enabled = projectOrchestrationEnabled(config);
  const threadRef = useOrchestratorThreadRef(environmentId);
  const workers = useAtomValue(leadWorkersAtom(enabled ? threadRef : null));
  const accessText = accessCopy(useOrchestratorAccess(environmentId), m);
  if (!enabled) {
    return (
      <SettingsPage>
        <CopyBlock headline={m(ORCHESTRATOR_OFF)} />
      </SettingsPage>
    );
  }
  return (
    <SettingsPage>
      {workers.hasSupervisedEdges ? (
        <GroupedSection title={m(orchestratorWorkersTitle)}>
          {workers.rows.map((row) => (
            <CopyBlock
              key={row.key}
              headline={row.title}
              detail={leadWorkerHealthLabel(row.health, m)}
            />
          ))}
        </GroupedSection>
      ) : null}
      <GroupedSection title={m(ACCESS_TITLE)}>
        <CopyBlock headline={accessText.headline} detail={accessText.detail} />
      </GroupedSection>
    </SettingsPage>
  );
}
