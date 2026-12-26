import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createProjectOrchestratorEnvironmentIdsAtom,
  projectOrchestratorOpenError,
} from "@t3tools/client-runtime/state/project-orchestration";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";

import {
  applyPendingScopedWrites,
  pendingScopedWritesAtom,
} from "../components/settings/scopedSettings";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { buildThreadRouteParams } from "../threadRoutes";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadStateAtom } from "./threads";
import { useAtomCommand } from "./use-atom-command";

const connectedMachines = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, { entry, connection, serverConfig }]) =>
      connection.phase === "connected"
        ? [{ environmentId, label: entry.target.label, connection, serverConfig }]
        : [],
  ),
);

export const projectOrchestratorEnvironmentIdsAtom = createProjectOrchestratorEnvironmentIdsAtom({
  connectedEnvironmentIdsAtom: Atom.make((get) =>
    get(connectedMachines).map((machine) => machine.environmentId),
  ),
  configsAtom: Atom.make((get) => {
    const machines = applyPendingScopedWrites(get(connectedMachines), get(pendingScopedWritesAtom));
    return new Map(
      machines.flatMap(({ environmentId, serverConfig }) =>
        serverConfig === null ? [] : [[environmentId, serverConfig] as const],
      ),
    );
  }),
  openPermissionAtom: serverEnvironment.openProjectOrchestrator.permissionAtom,
});

const openingCounts = new Map<EnvironmentId, number>();
export const openingProjectOrchestratorIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(
  Atom.withLabel("web-opening-project-orchestrator-ids"),
);

function markOpeningProjectOrchestrator(environmentId: EnvironmentId, delta: 1 | -1) {
  const nextCount = (openingCounts.get(environmentId) ?? 0) + delta;
  if (nextCount > 0) openingCounts.set(environmentId, nextCount);
  else openingCounts.delete(environmentId);
  appAtomRegistry.set(openingProjectOrchestratorIdsAtom, [...openingCounts.keys()]);
}

export function useIsOpeningProjectOrchestrator(): boolean {
  return useAtomValue(openingProjectOrchestratorIdsAtom).length > 0;
}

export const confirmedProjectOrchestratorKeysAtom = Atom.make<ReadonlyArray<string>>([]).pipe(
  Atom.withLabel("web-confirmed-project-orchestrator-keys"),
);

function rememberConfirmedProjectOrchestratorOpen(threadRef: ScopedThreadRef) {
  const key = scopedThreadKey(threadRef);
  const current = appAtomRegistry.get(confirmedProjectOrchestratorKeysAtom);
  if (!current.includes(key)) {
    appAtomRegistry.set(confirmedProjectOrchestratorKeysAtom, [...current, key]);
  }
}

export function clearConfirmedProjectOrchestratorOpen(threadKey: string) {
  const current = appAtomRegistry.get(confirmedProjectOrchestratorKeysAtom);
  if (current.includes(threadKey)) {
    appAtomRegistry.set(
      confirmedProjectOrchestratorKeysAtom,
      current.filter((candidate) => candidate !== threadKey),
    );
  }
}

export function useOpenProjectOrchestrator() {
  const m = useMessages();
  const router = useRouter();
  const openCommand = useAtomCommand(serverEnvironment.openProjectOrchestrator, {
    reportFailure: false,
  });

  return async (
    environmentId: EnvironmentId,
    options?: {
      readonly onBeforeNavigate?: (threadRef: ScopedThreadRef) => void;
      readonly onSameThread?: (threadRef: ScopedThreadRef) => void;
    },
  ): Promise<ScopedThreadRef | null> => {
    const requestingHref = router.state.location.href;
    markOpeningProjectOrchestrator(environmentId, 1);
    const result = await openCommand({ environmentId, input: {} });
    markOpeningProjectOrchestrator(environmentId, -1);

    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(projectOrchestratorOpenError),
            description:
              errorDisplayMessage(error, m) ??
              thrownErrorMessage(error, m) ??
              m(msg("An error occurred.")),
          }),
        );
      }
      return null;
    }

    const threadRef = scopeThreadRef(environmentId, result.value.threadId);
    const status = appAtomRegistry.get(environmentThreadDetails.statusAtom(threadRef));
    const syncError = appAtomRegistry.get(environmentThreadDetails.errorAtom(threadRef));
    if (status === "deleted" || syncError !== null) {
      appAtomRegistry.refresh(environmentThreadStateAtom(environmentId, threadRef.threadId));
    }

    if (router.state.location.href !== requestingHref) {
      return threadRef;
    }

    rememberConfirmedProjectOrchestratorOpen(threadRef);
    const params = buildThreadRouteParams(threadRef);
    const wasSameThread =
      router.buildLocation({ to: "/$environmentId/$threadId", params }).pathname ===
      router.state.location.pathname;
    options?.onBeforeNavigate?.(threadRef);
    await router.navigate({
      to: "/$environmentId/$threadId",
      params,
    });
    if (wasSameThread) {
      options?.onSameThread?.(threadRef);
    }
    return threadRef;
  };
}
