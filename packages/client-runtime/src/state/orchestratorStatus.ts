import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

export const ORCHESTRATOR_COMMAND = "orchestrator";
export const orchestratorCommandDescription = msg("Show Orchestrator workers and access");
export const orchestratorWorkersTitle = msg({
  context: "heading, supervised worker threads",
})`Workers`;

export function isOrchestratorCommand(text: string): boolean {
  return text.trim() === `/${ORCHESTRATOR_COMMAND}`;
}

export function orchestratorAccessLabel(mode: RuntimeMode, resolve: M): string {
  switch (mode) {
    case "approval-required":
      return resolve(msg("Supervised"));
    case "auto-accept-edits":
      return resolve(msg("Auto-accept edits"));
    case "auto":
      return resolve(msg("Auto"));
    case "full-access":
      return resolve(msg("Full access"));
  }
}

export function orchestratorPendingAccessNote(mode: RuntimeMode, resolve: M): string {
  return resolve(
    msg`Changes to ${{ mode: orchestratorAccessLabel(mode, resolve) }} from your next message.`,
  );
}

/** What project assignments get from this thread's runtime mode. */
export function orchestratorAccessSummary(mode: RuntimeMode, resolve: M = mSource): string {
  switch (mode) {
    case "full-access":
      return resolve(
        msg(
          "Project assignments inherit Full access from this thread. Provider support, managed policy, narrower nested requests and an agent's own approval rules can still limit them.",
        ),
      );
    case "auto":
      return resolve(
        msg(
          "Project assignments inherit Auto from this thread. Choose Full access in the composer for broader access, within provider and policy limits.",
        ),
      );
    case "auto-accept-edits":
      return resolve(
        msg(
          "Project assignments inherit Auto-accept edits from this thread. Choose Full access in the composer for broader access, within provider and policy limits.",
        ),
      );
    case "approval-required":
      return resolve(
        msg(
          "Project assignments run Supervised, like this thread, and ask for approvals. Choose Full access in the composer for broader access, within provider and policy limits.",
        ),
      );
  }
}

/**
 * The Orchestrator's current provider session, from its fresh-context runs (`/clear`): how many
 * there are and the latest one's id. A new marker means a new session, which shows the status
 * card again.
 */
export function orchestratorSessionMarker(
  runs: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly freshContext?: boolean | undefined;
  }>,
): string {
  const fresh = runs.filter((run) => run.freshContext === true && run.status !== "rolled_back");
  return `${fresh.length}:${fresh.at(-1)?.id ?? "start"}`;
}

const sessionOrdinal = (marker: string) => Number.parseInt(marker, 10);

export interface OrchestratorStatusDismissal {
  readonly session: string;
  /** Dismissed after `/clear` armed a fresh session, so it also covers the one session it starts. */
  readonly armed: boolean;
}

/** Status cards dismissed this app session, by scoped thread key. */
export const orchestratorStatusDismissalsAtom = Atom.make<
  Readonly<Record<string, OrchestratorStatusDismissal>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("orchestrator-status-dismissals"));

export function isOrchestratorStatusDismissed(
  dismissal: OrchestratorStatusDismissal | undefined,
  session: string,
): boolean {
  if (dismissal === undefined) return false;
  if (dismissal.session === session) return true;
  return dismissal.armed && sessionOrdinal(session) === sessionOrdinal(dismissal.session) + 1;
}

export function withOrchestratorStatusDismissed(
  dismissals: Readonly<Record<string, OrchestratorStatusDismissal>>,
  threadKey: string,
  dismissal: OrchestratorStatusDismissal,
): Readonly<Record<string, OrchestratorStatusDismissal>> {
  return { ...dismissals, [threadKey]: dismissal };
}

/** Call when `/clear` arms a fresh session in the Orchestrator, so its card shows again. */
export function withoutOrchestratorStatusDismissal(
  dismissals: Readonly<Record<string, OrchestratorStatusDismissal>>,
  threadKey: string,
): Readonly<Record<string, OrchestratorStatusDismissal>> {
  if (!(threadKey in dismissals)) return dismissals;
  const { [threadKey]: _removed, ...rest } = dismissals;
  return rest;
}
