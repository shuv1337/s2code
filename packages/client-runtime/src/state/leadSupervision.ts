import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  leadRefKey,
  supervisedSubjectKey,
  type LeadBinding,
  type LeadRef,
  type LeadSupervisionSnapshot,
  type SupervisionEdge,
} from "@t3tools/contracts/leadSupervision";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { parseThreadKey, threadKey } from "./entities.ts";

export type LeadSupervisionFreshness = "current" | "stale" | "unavailable";

export const EMPTY_LEAD_SUPERVISION_SNAPSHOT: LeadSupervisionSnapshot = Object.freeze({
  bindings: [],
  edges: [],
});

export interface EnvironmentLeadSupervisionState {
  readonly snapshot: LeadSupervisionSnapshot;
  readonly freshness: LeadSupervisionFreshness;
  readonly supported: boolean;
}

function hasLeadSupervisionCapability(
  config: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return config?.environment.capabilities.leadSupervision === true;
}

/** Disconnection degrades freshness; it never implies supervised work completed. */
function resolveEnvironmentFreshness(input: {
  readonly supported: boolean;
  readonly connectionPhase: EnvironmentConnectionPhase | undefined;
  readonly hasCachedSnapshot: boolean;
  readonly subscriptionFailed: boolean;
}): LeadSupervisionFreshness {
  if (!input.supported) return "unavailable";
  if (input.connectionPhase === "connected" && !input.subscriptionFailed) return "current";
  if (
    input.hasCachedSnapshot ||
    input.connectionPhase === "connecting" ||
    input.connectionPhase === "reconnecting"
  ) {
    return "stale";
  }
  return "unavailable";
}

/**
 * Merges supervision snapshots across connected environments, keeping the highest
 * generation per `(lead, generation)` binding and highest revision per subject edge.
 */
function mergeLeadSupervisionSnapshots(
  snapshots: ReadonlyArray<LeadSupervisionSnapshot>,
): LeadSupervisionSnapshot {
  if (snapshots.length === 0) return EMPTY_LEAD_SUPERVISION_SNAPSHOT;
  if (snapshots.length === 1) return snapshots[0]!;

  const bindingsByKey = new Map<string, LeadBinding>();
  const edgesBySubject = new Map<string, SupervisionEdge>();

  for (const snapshot of snapshots) {
    for (const binding of snapshot.bindings) {
      const key = `${leadRefKey(binding.lead)}\u0000${binding.generation}`;
      const existing = bindingsByKey.get(key);
      if (
        existing === undefined ||
        (existing.state === "active" && binding.state === "retired") ||
        (binding.retiredAt ?? "") > (existing.retiredAt ?? "")
      ) {
        bindingsByKey.set(key, binding);
      }
    }
    for (const edge of snapshot.edges) {
      const key = supervisedSubjectKey(edge.child);
      const existing = edgesBySubject.get(key);
      if (existing === undefined || edge.revision > existing.revision) {
        edgesBySubject.set(key, edge);
      }
    }
  }

  return {
    bindings: [...bindingsByKey.values()],
    edges: [...edgesBySubject.values()],
  };
}

export function findActiveLeadBindingForThread(
  snapshot: LeadSupervisionSnapshot,
  ref: ScopedThreadRef,
): LeadBinding | null {
  let active: LeadBinding | null = null;
  for (const binding of snapshot.bindings) {
    if (
      binding.state === "active" &&
      binding.target.environmentId === ref.environmentId &&
      binding.target.threadId === ref.threadId
    ) {
      if (active === null || binding.generation > active.generation) {
        active = binding;
      }
    }
  }
  return active;
}

export function findActiveBindingByLeadRef(
  snapshot: LeadSupervisionSnapshot,
  lead: LeadRef,
): LeadBinding | null {
  const key = leadRefKey(lead);
  let active: LeadBinding | null = null;
  for (const binding of snapshot.bindings) {
    if (binding.state === "active" && leadRefKey(binding.lead) === key) {
      if (active === null || binding.generation > active.generation) {
        active = binding;
      }
    }
  }
  return active;
}

function findSupervisorEdgeForThread(
  snapshot: LeadSupervisionSnapshot,
  ref: ScopedThreadRef,
): SupervisionEdge | null {
  const workerKey = supervisedSubjectKey({
    kind: "worker",
    environmentId: ref.environmentId,
    projectId: "" as never,
    threadId: ref.threadId,
  });
  const activeBinding = findActiveLeadBindingForThread(snapshot, ref);
  const leadKey =
    activeBinding === null
      ? null
      : supervisedSubjectKey({ kind: "lead", lead: activeBinding.lead });

  let matched: SupervisionEdge | null = null;
  for (const edge of snapshot.edges) {
    const key = supervisedSubjectKey(edge.child);
    if (key !== workerKey && (leadKey === null || key !== leadKey)) continue;
    if (matched === null || edge.revision > matched.revision) {
      matched = edge;
    }
  }
  return matched !== null && matched.parent !== null ? matched : null;
}

export function createLeadSupervisionAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly configValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "environment"> | null>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly subscriptionAtom: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<LeadSupervisionSnapshot, unknown>>;
}) {
  const environmentStateAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    let lastSnapshot: LeadSupervisionSnapshot | null = null;
    return Atom.make((get): EnvironmentLeadSupervisionState => {
      const config = get(input.configValueAtom(environmentId));
      const supported = hasLeadSupervisionCapability(config);
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      if (!supported) {
        return {
          snapshot: lastSnapshot ?? EMPTY_LEAD_SUPERVISION_SNAPSHOT,
          freshness: resolveEnvironmentFreshness({
            supported: false,
            connectionPhase,
            hasCachedSnapshot: lastSnapshot !== null,
            subscriptionFailed: false,
          }),
          supported: false,
        };
      }
      const result = get(input.subscriptionAtom({ environmentId, input: {} }));
      if (AsyncResult.isSuccess(result)) {
        lastSnapshot = result.value;
      }
      const subscriptionFailed = AsyncResult.isFailure(result) && !result.waiting;
      const freshness = resolveEnvironmentFreshness({
        supported: true,
        connectionPhase,
        hasCachedSnapshot: lastSnapshot !== null,
        subscriptionFailed,
      });
      return {
        snapshot: lastSnapshot ?? EMPTY_LEAD_SUPERVISION_SNAPSHOT,
        freshness,
        supported: true,
      };
    }).pipe(Atom.withLabel(`lead-supervision:environment:${environmentId}`));
  });

  const mergedSnapshotAtom = Atom.make((get): LeadSupervisionSnapshot => {
    const snapshots: LeadSupervisionSnapshot[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(environmentStateAtomFamily(environmentId));
      if (state.snapshot.bindings.length > 0 || state.snapshot.edges.length > 0) {
        snapshots.push(state.snapshot);
      }
    }
    return mergeLeadSupervisionSnapshots(snapshots);
  }).pipe(Atom.withLabel("lead-supervision:merged-snapshot"));

  const freshnessByEnvironmentAtom = Atom.make(
    (get): ReadonlyMap<EnvironmentId, LeadSupervisionFreshness> => {
      const map = new Map<EnvironmentId, LeadSupervisionFreshness>();
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        const phase = get(input.connectionPhaseAtom(environmentId));
        const config = get(input.configValueAtom(environmentId));
        if (hasLeadSupervisionCapability(config)) {
          map.set(environmentId, get(environmentStateAtomFamily(environmentId)).freshness);
        } else {
          map.set(
            environmentId,
            phase === "connected"
              ? "current"
              : phase === "connecting" || phase === "reconnecting"
                ? "stale"
                : "unavailable",
          );
        }
      }
      return map;
    },
  ).pipe(Atom.withLabel("lead-supervision:freshness-by-environment"));

  const activeLeadBindingAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): LeadBinding | null =>
      findActiveLeadBindingForThread(get(mergedSnapshotAtom), ref),
    ).pipe(Atom.withLabel(`lead-supervision:active-binding:${key}`));
  });

  const supervisorEdgeAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): SupervisionEdge | null =>
      findSupervisorEdgeForThread(get(mergedSnapshotAtom), ref),
    ).pipe(Atom.withLabel(`lead-supervision:supervisor-edge:${key}`));
  });

  const emptyBindingAtom = Atom.make<LeadBinding | null>(null);
  const emptyEdgeAtom = Atom.make<SupervisionEdge | null>(null);

  return {
    environmentStateAtom: environmentStateAtomFamily,
    mergedSnapshotAtom,
    freshnessByEnvironmentAtom,
    activeLeadBindingAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? emptyBindingAtom : activeLeadBindingAtomFamily(threadKey(ref)),
    supervisorEdgeAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? emptyEdgeAtom : supervisorEdgeAtomFamily(threadKey(ref)),
  };
}
