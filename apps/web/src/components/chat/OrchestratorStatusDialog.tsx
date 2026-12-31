import { useAtomValue } from "@effect/atom-react";
import { deriveLeadStatus } from "@t3tools/client-runtime/state/lead-presentation";
import {
  orchestratorAccessSummary,
  orchestratorPendingAccessNote,
  orchestratorWorkersTitle,
} from "@t3tools/client-runtime/state/orchestrator-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { T, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { leadWorkersAtom } from "../../state/threads";
import { OrchestratorWorkers } from "./OrchestratorWorkers";
import { Badge } from "../ui/badge";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import {
  closeOrchestratorStatusDialog,
  orchestratorStatusDialogAtom,
} from "./orchestratorStatusDialogState";
import { runtimeModeConfig } from "./runtimeModeConfig";

interface OrchestratorStatusProps {
  readonly environmentId: EnvironmentId;
  readonly runtimeMode: RuntimeMode;
  /** The composer's mode is not the thread's yet; the next message applies it. */
  readonly pendingRuntimeMode: RuntimeMode | null;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}

export function OrchestratorStatusDialogHost(
  props: OrchestratorStatusProps & { readonly threadKey: string | null },
) {
  const openThreadKey = useAtomValue(orchestratorStatusDialogAtom);
  return (
    <Dialog
      open={openThreadKey !== null && openThreadKey === props.threadKey}
      onOpenChange={(open) => {
        if (!open) closeOrchestratorStatusDialog();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Orchestrator status</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <OrchestratorStatusSections {...props} />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function Section(props: {
  readonly title: ReactNode;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-2 text-sm text-muted-foreground">
      <div className="flex min-h-7 items-center gap-2">
        <h3 className="text-sm font-medium text-foreground">{props.title}</h3>
        {props.aside}
      </div>
      {props.children}
    </section>
  );
}

function OrchestratorStatusSections(props: OrchestratorStatusProps) {
  const m = useMessages();
  const { environmentId, runtimeMode } = props;
  const workers = useAtomValue(
    leadWorkersAtom({
      environmentId,
      threadId: projectOrchestratorThreadId(environmentId),
    }),
  );
  const workersStatus = deriveLeadStatus(workers, m);
  const { environments } = useEnvironments();
  const projects = useProjects();
  const environmentLabels = new Map<EnvironmentId, string>();
  for (const env of environments) {
    environmentLabels.set(env.entry.target.environmentId, env.entry.target.label);
  }
  return (
    <>
      {workers.hasSupervisedEdges ? (
        <Section
          title={m(orchestratorWorkersTitle)}
          aside={
            workersStatus !== null ? <Badge variant="outline">{workersStatus.label}</Badge> : null
          }
        >
          <OrchestratorWorkers
            projection={workers}
            parentThreadRef={{
              environmentId,
              threadId: projectOrchestratorThreadId(environmentId),
            }}
            environmentLabels={environmentLabels}
            projects={projects.map((project) => ({
              environmentId: project.environmentId,
              id: project.id,
              name: project.title,
            }))}
            onOpenThread={
              props.onOpenThread === undefined
                ? undefined
                : (threadId, targetEnvId) => {
                    closeOrchestratorStatusDialog();
                    props.onOpenThread?.(threadId, targetEnvId);
                  }
            }
          />
        </Section>
      ) : null}

      <Section
        title={<T context="heading, what agents may do without asking">Access</T>}
        aside={<Badge variant="outline">{m(runtimeModeConfig[runtimeMode].label)}</Badge>}
      >
        <p>{orchestratorAccessSummary(runtimeMode, m)}</p>
        {props.pendingRuntimeMode !== null ? (
          <p>{orchestratorPendingAccessNote(props.pendingRuntimeMode, m)}</p>
        ) : null}
      </Section>
    </>
  );
}
