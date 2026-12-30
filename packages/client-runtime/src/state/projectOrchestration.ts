import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProjectAssignment,
  projectOrchestratorThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

export const projectOrchestrationKeywords = msg(
  "beta orchestrate projects linked tasks worktree lineage subagents delegate",
);
export const projectOrchestratorOpenError = msg("Could not open Orchestrator");
export const projectOrchestratorPrompt = msg("Name the projects and describe what you need.");
export const projectOrchestratorTitle = msg("Orchestrator");
export const projectOrchestrationTitle = msg("Project orchestration");
export const projectOrchestrationDescription = msg(
  "Show Orchestrator above your threads. Project assignments inherit its access mode within provider and policy limits. Follow them in Lineage. Turning this off keeps tasks running.",
);

/** Assigned projects own their conversation even when the management row is turned off. */
export function isLocalProjectAssignment(
  environmentId: EnvironmentId,
  thread: { readonly id: ThreadId; readonly delegatedFrom?: ScopedThreadRef | null | undefined },
) {
  return (
    isProjectAssignment(thread.id) &&
    thread.delegatedFrom?.environmentId === environmentId &&
    thread.delegatedFrom.threadId === projectOrchestratorThreadId(environmentId)
  );
}

export function projectOrchestrationEnabled(
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
) {
  return (
    config?.environment.capabilities.projectOrchestration === true &&
    config.settings.projectOrchestrationEnabled === true
  );
}

export function isProjectOrchestratorThread(thread: {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
}) {
  return thread.id === projectOrchestratorThreadId(thread.environmentId);
}

export function projectOrchestratorDisplayTitle(
  thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly title: string;
  } | null,
  resolve: (title: typeof projectOrchestratorTitle) => string,
) {
  return thread === null || (isProjectOrchestratorThread(thread) && thread.title === "Orchestrator")
    ? resolve(projectOrchestratorTitle)
    : thread.title;
}

export function isProjectOrchestrator(
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
  threadId: ThreadId | null,
) {
  return (
    config != null &&
    projectOrchestrationEnabled(config) &&
    threadId === projectOrchestratorThreadId(config.environment.environmentId)
  );
}

export function createProjectOrchestratorEnvironmentIdsAtom(input: {
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly configsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment" | "settings">>
  >;
  readonly openPermissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}): Atom.Atom<ReadonlyArray<EnvironmentId>> {
  return Atom.make((get) => {
    const configs = get(input.configsAtom);
    const next = get(input.connectedEnvironmentIdsAtom).filter(
      (environmentId) =>
        projectOrchestrationEnabled(configs.get(environmentId)) &&
        get(input.openPermissionAtom(environmentId)),
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((environmentId, index) => environmentId === previous[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel("project-orchestrator-environment-ids"));
}

export function withoutProjectOrchestratorThreads<
  Thread extends { readonly environmentId: EnvironmentId; readonly id: ThreadId },
>(
  threads: ReadonlyArray<Thread>,
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<Thread> {
  if (environmentIds.length === 0) return threads;
  const threadIdByEnvironment = new Map(
    environmentIds.map((environmentId) => [
      environmentId,
      projectOrchestratorThreadId(environmentId),
    ]),
  );
  const kept = threads.filter(
    (thread) => threadIdByEnvironment.get(thread.environmentId) !== thread.id,
  );
  return kept.length === threads.length ? threads : kept;
}
