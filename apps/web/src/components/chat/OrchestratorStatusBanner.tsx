import { useAtomValue } from "@effect/atom-react";
import { deriveLeadStatus } from "@t3tools/client-runtime/state/lead-presentation";
import {
  orchestratorAccessLabel,
  orchestratorPendingAccessNote,
} from "@t3tools/client-runtime/state/orchestrator-status";
import { projectOrchestratorTitle } from "@t3tools/client-runtime/state/project-orchestration";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { mSource, msg, T, useMessages } from "gt-react";
import { GitForkIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { leadWorkersAtom } from "../../state/threads";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

interface OrchestratorStatusBannerInput {
  readonly environmentId: EnvironmentId;
  readonly runtimeMode: RuntimeMode;
  /** The composer's mode is not the thread's yet; the next message applies it. */
  readonly pendingRuntimeMode: RuntimeMode | null;
  readonly onOpenDetails: () => void;
}

export function orchestratorStatusBannerItem(
  input: OrchestratorStatusBannerInput & { readonly onDismiss: () => void },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "orchestrator-status",
    variant: "info",
    icon: <GitForkIcon />,
    title: resolve(projectOrchestratorTitle),
    description: (
      <StatusHeadline environmentId={input.environmentId} runtimeMode={input.runtimeMode} />
    ),
    actions: (
      <Button size="xs" variant="ghost" onClick={input.onOpenDetails}>
        <T context="button, opens the Orchestrator status dialog">Details</T>
      </Button>
    ),
    dismissLabel: resolve(msg("Hide Orchestrator status for this session")),
    onDismiss: input.onDismiss,
    children:
      input.pendingRuntimeMode !== null ? (
        <p className="pb-1.5 text-sm">
          {orchestratorPendingAccessNote(input.pendingRuntimeMode, resolve)}
        </p>
      ) : null,
  };
}

function StatusHeadline(
  props: Pick<OrchestratorStatusBannerInput, "environmentId" | "runtimeMode">,
) {
  const m = useMessages();
  const headline = orchestratorAccessLabel(props.runtimeMode, m);
  const workers = useAtomValue(
    leadWorkersAtom({
      environmentId: props.environmentId,
      threadId: projectOrchestratorThreadId(props.environmentId),
    }),
  );
  const leadStatus = workers.hasSupervisedEdges ? deriveLeadStatus(workers, m) : null;
  return leadStatus !== null ? `${leadStatus.label} · ${headline}` : headline;
}
