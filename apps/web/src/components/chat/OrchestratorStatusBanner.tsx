import { useAtomValue } from "@effect/atom-react";
import { deriveLeadStatus } from "@t3tools/client-runtime/state/lead-presentation";
import {
  orchestratorAccessSummary,
  orchestratorCommandsHint,
  orchestratorPendingAccessNote,
} from "@t3tools/client-runtime/state/orchestrator-weights";
import { projectOrchestratorTitle } from "@t3tools/client-runtime/state/project-orchestration";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { mSource, msg, T, useMessages } from "gt-react";
import { GitForkIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { useOrchestratorWeights } from "../../state/orchestratorWeights";
import { leadWorkersAtom } from "../../state/threads";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

interface OrchestratorStatusBannerInput {
  readonly environmentId: EnvironmentId;
  readonly runtimeMode: RuntimeMode;
  /** The composer's mode is not the thread's yet; the next message applies it. */
  readonly pendingRuntimeMode: RuntimeMode | null;
  readonly onOpenDetails: () => void;
  readonly onDraftComparison: () => void;
}

/** The Orchestrator thread's status. The parts that need the weights read them while mounted. */
export function orchestratorStatusBannerItem(
  input: OrchestratorStatusBannerInput & { readonly onDismiss: () => void },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "orchestrator-status",
    variant: "info",
    icon: <GitForkIcon />,
    title: resolve(projectOrchestratorTitle),
    description: <WeightsHeadline environmentId={input.environmentId} />,
    actions: <StatusActions {...input} />,
    dismissLabel: resolve(msg("Hide Orchestrator status for this session")),
    onDismiss: input.onDismiss,
    children: <StatusBody {...input} />,
  };
}

function WeightsHeadline(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const { headline } = useOrchestratorWeights(props.environmentId);
  const workers = useAtomValue(
    leadWorkersAtom({
      environmentId: props.environmentId,
      threadId: projectOrchestratorThreadId(props.environmentId),
    }),
  );
  const leadStatus = deriveLeadStatus(workers, m);
  return leadStatus !== null ? `${leadStatus.label} · ${headline}` : headline;
}

function StatusActions(props: OrchestratorStatusBannerInput) {
  const { indicator } = useOrchestratorWeights(props.environmentId);
  return (
    <>
      {indicator.kind === "unmeasured" ? (
        <Button size="xs" variant="ghost" onClick={props.onDraftComparison}>
          <T>Draft a comparison</T>
        </Button>
      ) : null}
      <Button size="xs" variant="ghost" onClick={props.onOpenDetails}>
        <T context="button, opens the Orchestrator status dialog">Details</T>
      </Button>
    </>
  );
}

function StatusBody(props: OrchestratorStatusBannerInput) {
  const m = useMessages();
  const { detail } = useOrchestratorWeights(props.environmentId);
  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body className="flex flex-col gap-1 pe-2 pb-1.5 text-muted-foreground">
        <p className="text-foreground">
          {orchestratorAccessSummary(props.runtimeMode, m)}
          {props.pendingRuntimeMode !== null
            ? ` ${orchestratorPendingAccessNote(props.pendingRuntimeMode, m)}`
            : null}
        </p>
        {detail ? <p>{detail}</p> : null}
        <p>{orchestratorCommandsHint(m)}</p>
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}
