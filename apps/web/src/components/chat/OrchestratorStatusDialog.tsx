import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { deriveLeadStatus } from "@t3tools/client-runtime/state/lead-presentation";
import {
  ORCHESTRATOR_SLASH_COMMANDS,
  orchestratorAccessSummary,
  orchestratorConfidenceExplanation,
  orchestratorConfidenceLabel,
  orchestratorPendingAccessNote,
  orchestratorRubricExplanation,
  orchestratorRubricRows,
  orchestratorSlashCommandDescription,
  type OrchestratorSlashCommand,
} from "@t3tools/client-runtime/state/orchestrator-weights";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import type { OrchestratorTrial } from "@t3tools/contracts/orchestratorWeights";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useOrchestratorWeights } from "../../state/orchestratorWeights";
import { serverEnvironment } from "../../state/server";
import { leadWorkersAtom } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { OrchestratorWorkers } from "./OrchestratorWorkers";
import { RelativeTime } from "../RelativeTime";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { stackedThreadToast, toastManager } from "../ui/toast";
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
  readonly onDraftComparison: () => void;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}

/** `/orchestrator` opens at the top, where Access is. */
type SectionHeadings = Record<OrchestratorSlashCommand, RefObject<HTMLHeadingElement | null>>;

export function OrchestratorStatusDialogHost(
  props: OrchestratorStatusProps & { readonly threadKey: string | null },
) {
  const { threadKey, onDraftComparison, ...status } = props;
  const entry = useAtomValue(orchestratorStatusDialogAtom);
  const command = entry !== null && entry.threadKey === threadKey ? entry.command : null;
  const headings: SectionHeadings = {
    orchestrator: useRef<HTMLHeadingElement>(null),
    weights: useRef<HTMLHeadingElement>(null),
    confidence: useRef<HTMLHeadingElement>(null),
  };
  return (
    <Dialog
      open={command !== null}
      onOpenChange={(open) => {
        if (!open) closeOrchestratorStatusDialog();
      }}
    >
      <DialogPopup
        className="max-w-2xl"
        initialFocus={() => {
          const heading = command === null ? null : headings[command].current;
          heading?.scrollIntoView({ block: "start" });
          return heading ?? true;
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <T>Orchestrator status</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              What project assignments may do, and what model comparisons on this environment have
              measured.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <OrchestratorStatusSections
            {...status}
            headings={headings}
            onDraftComparison={() => {
              closeOrchestratorStatusDialog();
              onDraftComparison();
            }}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function Section(props: {
  readonly title: ReactNode;
  readonly headingRef?: RefObject<HTMLHeadingElement | null>;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-2 text-sm text-muted-foreground">
      <div className="flex min-h-7 items-center gap-2">
        <h3
          ref={props.headingRef}
          tabIndex={-1}
          className="scroll-mt-2 text-sm font-medium text-foreground outline-none"
        >
          {props.title}
        </h3>
        {props.aside}
      </div>
      {props.children}
    </section>
  );
}

function OrchestratorStatusSections(
  props: OrchestratorStatusProps & { readonly headings: SectionHeadings },
) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, headings, runtimeMode } = props;
  const { snapshot, indicator, headline, detail, refresh } = useOrchestratorWeights(environmentId);
  const models = snapshot?.models ?? [];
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
          title={<T context="heading, supervised worker threads">Workers</T>}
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
        headingRef={headings.orchestrator}
        aside={<Badge variant="outline">{m(runtimeModeConfig[runtimeMode].label)}</Badge>}
      >
        <p>{orchestratorAccessSummary(runtimeMode, m)}</p>
        {props.pendingRuntimeMode !== null ? (
          <p>{orchestratorPendingAccessNote(props.pendingRuntimeMode, m)}</p>
        ) : null}
      </Section>

      <Section
        title={<T context="heading, scores used to compare models">Weights</T>}
        headingRef={headings.weights}
      >
        <p className="text-foreground">{headline}</p>
        {detail ? <p>{detail}</p> : null}
        {indicator.kind === "unmeasured" ? (
          <div>
            <Button size="sm" variant="outline" onClick={props.onDraftComparison}>
              <T>Draft a comparison</T>
            </Button>
          </div>
        ) : indicator.kind === "unavailable" ? (
          <div>
            <Button size="sm" variant="outline" onClick={refresh}>
              <T>Try again</T>
            </Button>
          </div>
        ) : null}
        {models.length > 0 ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <T context="table column, AI model">Model</T>
                </TableHead>
                <TableHead>
                  <T context="table column, provider instance">Instance</T>
                </TableHead>
                <TableHead>
                  <T>Weighted score</T>
                </TableHead>
                <TableHead>
                  <T context="table column, number of recorded trials">Trials</T>
                </TableHead>
                <TableHead>
                  <T>Last recorded</T>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {models.map((model) => (
                <TableRow key={`${model.instanceId}\0${model.model}`}>
                  <TableCell>
                    <span className="font-mono text-foreground">{model.model}</span>
                  </TableCell>
                  <TableCell>
                    <span className="font-mono">{model.instanceId}</span>
                  </TableCell>
                  <TableCell>
                    <span className="tabular-nums text-foreground">{model.weightedScore}</span>
                  </TableCell>
                  <TableCell>
                    <span className="tabular-nums">{model.trialCount}</span>
                  </TableCell>
                  <TableCell>
                    <RelativeTime timestamp={model.lastRecordedAt} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
        {snapshot ? (
          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <h4 className="text-xs font-medium text-foreground">
              <T>Default scoring rubric</T>
            </h4>
            <p className="text-xs">{orchestratorRubricExplanation(m)}</p>
            <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
              {orchestratorRubricRows(snapshot, m).map((row) => (
                <div key={row.criterion} className="flex justify-between gap-2">
                  <dt>{row.label}</dt>
                  <dd className="tabular-nums text-foreground">{`${row.weight}%`}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : null}
      </Section>

      <Section
        title={<T context="heading, how well measured each score is">Confidence</T>}
        headingRef={headings.confidence}
      >
        <p>{orchestratorConfidenceExplanation(m)}</p>
        {models.length > 0 ? (
          <ul className="flex flex-col gap-1 text-xs">
            {models.map((model) => (
              <li
                key={`${model.instanceId}\0${model.model}`}
                className="flex min-w-0 items-center gap-2"
              >
                <span className="min-w-0 truncate font-mono text-foreground">{model.model}</span>
                <span className="min-w-0 truncate font-mono">{model.instanceId}</span>
                <span className="ms-auto shrink-0 tabular-nums">
                  {gt`${plural(
                    { count: model.trialCount },
                    {
                      one: part`${{ count: model.trialCount }} trial`,
                      other: part`${{ count: model.trialCount }} trials`,
                    },
                  )}`}
                </span>
                <Badge variant="outline">{orchestratorConfidenceLabel(model.confidence, m)}</Badge>
              </li>
            ))}
          </ul>
        ) : indicator.kind === "unmeasured" ? (
          <p>
            <T>Not measured yet. Confidence appears once trials are recorded.</T>
          </p>
        ) : null}
      </Section>

      {snapshot ? (
        <RecentTrials
          environmentId={environmentId}
          trials={snapshot.recentTrials}
          trialCount={snapshot.trialCount}
        />
      ) : null}

      <Section title={<T context="heading, slash commands">Commands</T>}>
        <dl className="flex flex-col gap-1">
          {ORCHESTRATOR_SLASH_COMMANDS.map((command) => (
            <div key={command} className="flex gap-3">
              <dt className="w-28 shrink-0 font-mono text-foreground">{`/${command}`}</dt>
              <dd className="min-w-0">{orchestratorSlashCommandDescription(command, m)}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </>
  );
}

function RecentTrials(props: {
  readonly environmentId: EnvironmentId;
  readonly trials: ReadonlyArray<OrchestratorTrial>;
  readonly trialCount: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, trials, trialCount } = props;
  const canClear = useAtomValue(
    serverEnvironment.clearOrchestratorTrials.permissionAtom(environmentId),
  );
  const clearTrials = useAtomCommand(serverEnvironment.clearOrchestratorTrials, {
    reportFailure: false,
  });
  // Clears share one flight per environment, so a second one waits for the first.
  const [clearing, setClearing] = useState(false);
  const [confirmingClearAll, setConfirmingClearAll] = useState(false);

  const clear = async (trial?: OrchestratorTrial) => {
    setClearing(true);
    const result = await clearTrials({
      environmentId,
      input: trial === undefined ? {} : { trialIds: [trial.id] },
    });
    setClearing(false);
    if (result._tag === "Success") {
      setConfirmingClearAll(false);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          trial === undefined ? gt`Could not clear the trials` : gt`Could not remove the trial`,
        description:
          errorDisplayMessage(error, m) ?? thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      }),
    );
  };

  return (
    <Section
      title={<T>Recent trials</T>}
      aside={
        canClear && trialCount > 0 ? (
          <span className="ms-auto">
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={clearing}
              onClick={() => setConfirmingClearAll(true)}
            >
              <T context="button, removes every recorded trial">Clear all</T>
            </Button>
          </span>
        ) : null
      }
    >
      {trials.length === 0 ? (
        <p>
          <T>No trials recorded yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col divide-y">
          {trials.map((trial) => (
            <li key={trial.id} className="flex min-w-0 items-center gap-2 py-1.5">
              <span className="min-w-0 flex-1">
                <span dir="auto" className="block truncate text-foreground">
                  {trial.task}
                </span>
                <span className="flex min-w-0 gap-2 text-xs">
                  <span className="min-w-0 truncate font-mono">{trial.model}</span>
                  <span className="min-w-0 truncate font-mono">{trial.instanceId}</span>
                  <span className="shrink-0">
                    <RelativeTime timestamp={trial.recordedAt} />
                  </span>
                </span>
              </span>
              {canClear ? (
                <SharedTooltipTrigger
                  label={gt`Remove trial`}
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      disabled={clearing}
                      aria-label={gt`Remove trial: ${{ task: trial.task }}`}
                      onClick={() => void clear(trial)}
                    >
                      <Trash2Icon />
                    </Button>
                  }
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {trialCount > trials.length ? (
        <p className="text-xs">
          <T>
            Showing the latest <Var>{trials.length}</Var> of <Var>{trialCount}</Var> trials.
          </T>
        </p>
      ) : null}
      <AlertDialog open={confirmingClearAll} onOpenChange={setConfirmingClearAll}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Clear all recorded trials?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Every model on this environment goes back to not measured. You cannot undo this.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={clearing} onClick={() => void clear()}>
              <T context="button, removes every recorded trial">Clear all</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </Section>
  );
}
