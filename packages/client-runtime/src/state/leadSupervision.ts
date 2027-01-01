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
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { offersLinkedEnvironments } from "../linkRequest.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { parseThreadKey, threadKey } from "./entities.ts";

export type LeadSupervisionFreshness = "current" | "stale" | "unavailable";

export const EMPTY_LEAD_SUPERVISION_SNAPSHOT: LeadSupervisionSnapshot = Object.freeze({
  bindings: [],
  edges: [],
});

/**
 * For each environment that answered in this session, the environments it says it links to. A
 * mirror counts only while its target lists the mirror's home and the home lists the target;
 * an environment with no entry vouches for nothing.
 */
export type LeadMirrorLinks = ReadonlyMap<EnvironmentId, ReadonlySet<EnvironmentId>>;

const NO_LEAD_MIRROR_LINKS: LeadMirrorLinks = new Map();
const NO_LEAD_MIRRORS: ReadonlyArray<LeadBinding> = [];
const NO_PHASE = Atom.make<EnvironmentConnectionPhase | undefined>(undefined);
const LINK_NAMES_RECHECK_MS = 30_000;
/** How long a verified answer stands with no fresh one to replace it, as when a re-read hangs. */
const MIRROR_LINK_MAX_AGE_MS = 60_000;

type LinkNamesResult = AsyncResult.AsyncResult<
  { readonly links: ReadonlyArray<{ readonly environmentId: EnvironmentId }> },
  unknown
>;

/** What one environment said it links to since this client began asking it. */
interface LinkSession {
  /** Only a read that settled at or after this restores trust; an older answer is another session's. */
  readonly startedAt: number;
  /** Null until the environment answers in this session, and again once a read fails or ages out. */
  linked: ReadonlySet<EnvironmentId> | null;
  /** When the read behind `linked` settled. */
  verifiedAt: number;
}

type LeadSupervisionConfig = Pick<ServerConfig, "environment" | "managedPolicy">;

// The attempt each environment's supervision stream is on, and the attempt that sent each
// snapshot. A replaced session or a retry starts one with no word to the stream's reader: the
// phase stays connected and nothing fails, while the snapshot on hand is the last attempt's.
const attemptBySnapshot = new WeakMap<LeadSupervisionSnapshot, object>();
const streamAttemptAtom = Atom.family((_: EnvironmentId) =>
  Atom.make<object | null>(null).pipe(Atom.keepAlive),
);

/** Starts an attempt of an environment's supervision stream; its fresh input names it. */
export function beginSupervisionAttempt(registry: AtomRegistry.AtomRegistry, id: EnvironmentId) {
  const attempt = {};
  registry.set(streamAttemptAtom(id), attempt);
  return attempt;
}

/** Names the attempt that sent a snapshot, which is live only until the stream starts another. */
export function sentBySupervisionAttempt(attempt: object, snapshot: LeadSupervisionSnapshot) {
  attemptBySnapshot.set(snapshot, attempt);
  return snapshot;
}

export interface EnvironmentLeadSupervisionState {
  readonly snapshot: LeadSupervisionSnapshot;
  readonly freshness: LeadSupervisionFreshness;
  readonly supported: boolean;
  /** The snapshot was sent over the connection that is up right now, so a mirror may rest on it. */
  readonly live: boolean;
}

function hasLeadSupervisionCapability(config: LeadSupervisionConfig | null | undefined): boolean {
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

function sameEnvironmentIds(
  left: ReadonlySet<EnvironmentId> | null,
  right: ReadonlySet<EnvironmentId>,
): boolean {
  if (left === null || left.size !== right.size) return false;
  for (const environmentId of right) {
    if (!left.has(environmentId)) return false;
  }
  return true;
}

/**
 * Asks for link names again once the build that found them wanting is over, unless by then
 * nobody wants them or a read is already under way.
 */
function rereadLinkNames(
  registry: AtomRegistry.AtomRegistry,
  namesAtom: Atom.Atom<LinkNamesResult>,
  stillWanted: () => boolean,
): void {
  registry.schedulerAsync.makeDispatcher().scheduleTask(() => {
    if (stillWanted() && !registry.get(namesAtom).waiting) registry.refresh(namesAtom);
  }, 0);
}

/** `threadKey` joins its parts with a NUL and escapes nothing, so an id holding one cannot be keyed. */
const fitsScopedKey = (id: string): boolean => !id.includes("\u0000");

/** Whether each of two environments said, in this session, that it links to the other. */
export function linkEachOther(
  links: LeadMirrorLinks | undefined,
  left: EnvironmentId,
  right: EnvironmentId,
): boolean {
  return links?.get(left)?.has(right) === true && links.get(right)?.has(left) === true;
}

function isPreferredBindingForLead(candidate: LeadBinding, current: LeadBinding): boolean {
  if (candidate.generation !== current.generation) {
    return candidate.generation > current.generation;
  }
  if (candidate.state !== current.state) {
    return candidate.state === "retired";
  }
  return (candidate.retiredAt ?? "") > (current.retiredAt ?? "");
}

/**
 * Keeps only the bindings and edges `environmentId` owns, so no server injects records for
 * another. A binding it homes may target a thread elsewhere (a mirror of a lead on a linked
 * environment): that says what it supervises, never that the target thread is a lead. An id
 * that cannot be keyed is dropped here, before any lookup can read it as another thread.
 */
export function filterAuthoritativeLeadSnapshot(
  environmentId: EnvironmentId,
  snapshot: LeadSupervisionSnapshot,
): LeadSupervisionSnapshot {
  const bindings = snapshot.bindings.filter(
    ({ lead, target }) =>
      lead.homeEnvironmentId === environmentId &&
      fitsScopedKey(target.environmentId) &&
      fitsScopedKey(target.projectId) &&
      fitsScopedKey(target.threadId),
  );
  const edges = snapshot.edges.filter((edge) => {
    if (edge.parent !== null && edge.parent.homeEnvironmentId !== environmentId) return false;
    if (edge.previousParent != null && edge.previousParent.homeEnvironmentId !== environmentId) {
      return false;
    }
    return edge.child.kind === "lead"
      ? edge.child.lead.homeEnvironmentId === environmentId
      : edge.child.environmentId === environmentId && fitsScopedKey(edge.child.threadId);
  });
  return bindings.length === snapshot.bindings.length && edges.length === snapshot.edges.length
    ? snapshot
    : { bindings, edges };
}

/**
 * Resolves the highest-generation binding per logical `LeadRef` across both active and retired
 * states so a newer retired or rotated binding always supersedes any older active binding.
 */
export function latestBindingsByLeadKey(
  snapshot: LeadSupervisionSnapshot,
): ReadonlyMap<string, LeadBinding> {
  const latest = new Map<string, LeadBinding>();
  for (const binding of snapshot.bindings) {
    const key = leadRefKey(binding.lead);
    const existing = latest.get(key);
    if (existing === undefined || isPreferredBindingForLead(binding, existing)) {
      latest.set(key, binding);
    }
  }
  return latest;
}

/**
 * Merges supervision snapshots across connected environments, superseding older generations per
 * logical `LeadRef` and keeping the highest revision per subject edge.
 */
function mergeLeadSupervisionSnapshots(
  snapshots: ReadonlyArray<LeadSupervisionSnapshot>,
): LeadSupervisionSnapshot {
  if (snapshots.length === 0) return EMPTY_LEAD_SUPERVISION_SNAPSHOT;

  const latestByLead = new Map<string, LeadBinding>();
  const edgesBySubject = new Map<string, SupervisionEdge>();

  for (const snapshot of snapshots) {
    for (const binding of snapshot.bindings) {
      const key = leadRefKey(binding.lead);
      const existing = latestByLead.get(key);
      if (existing === undefined || isPreferredBindingForLead(binding, existing)) {
        latestByLead.set(key, binding);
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
    bindings: [...latestByLead.values()],
    edges: [...edgesBySubject.values()],
  };
}

/**
 * The binding that makes `ref` a lead. Only the thread's own environment can say so: a mirror
 * binding homed elsewhere never gives lead status to a thread its environment did not bind.
 */
export function findActiveLeadBindingForThread(
  snapshot: LeadSupervisionSnapshot,
  ref: ScopedThreadRef,
): LeadBinding | null {
  let active: LeadBinding | null = null;
  for (const binding of latestBindingsByLeadKey(snapshot).values()) {
    if (
      binding.state === "active" &&
      binding.lead.homeEnvironmentId === ref.environmentId &&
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

/**
 * The mirrors of a thread's own lead: active bindings homed elsewhere for the same thread and
 * project. A mirror is only its home's word, so it counts while the thread's environment and
 * that home each link to the other; either end dropping its link withdraws it.
 */
export function verifiedLeadMirrors(
  snapshot: LeadSupervisionSnapshot,
  links: LeadMirrorLinks | undefined,
): (lead: LeadBinding) => ReadonlyArray<LeadBinding> {
  if (links === undefined || links.size === 0) return () => NO_LEAD_MIRRORS;
  const mirrorsByThreadKey = new Map<string, LeadBinding[]>();
  const latest = [...latestBindingsByLeadKey(snapshot)].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const [, binding] of latest) {
    const { target } = binding;
    const home = binding.lead.homeEnvironmentId;
    if (
      binding.state !== "active" ||
      home === target.environmentId ||
      !linkEachOther(links, target.environmentId, home)
    ) {
      continue;
    }
    const key = threadKey(target);
    const mirrors = mirrorsByThreadKey.get(key);
    if (mirrors) mirrors.push(binding);
    else mirrorsByThreadKey.set(key, [binding]);
  }
  return (lead) =>
    lead.lead.homeEnvironmentId !== lead.target.environmentId
      ? NO_LEAD_MIRRORS
      : (mirrorsByThreadKey.get(threadKey(lead.target)) ?? NO_LEAD_MIRRORS).filter(
          (mirror) => mirror.target.projectId === lead.target.projectId,
        );
}

export function findActiveBindingByLeadRef(
  snapshot: LeadSupervisionSnapshot,
  lead: LeadRef,
): LeadBinding | null {
  const latest = latestBindingsByLeadKey(snapshot).get(leadRefKey(lead));
  return latest !== undefined && latest.state === "active" ? latest : null;
}

/**
 * The edge that puts `ref` under a parent lead. As on the server, the lead bound to the thread
 * answers first and its worker edge only when that lead has no parent: a worker detached to
 * become a lead keeps its old edge, at a higher revision than the lead's new one.
 */
export function findSupervisorEdgeForThread(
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
  const leadKey = activeBinding === null ? null : leadRefKey(activeBinding.lead);

  let leadEdge: SupervisionEdge | null = null;
  let workerEdge: SupervisionEdge | null = null;
  for (const edge of snapshot.edges) {
    const key = supervisedSubjectKey(edge.child);
    if (key === leadKey) {
      if (leadEdge === null || edge.revision > leadEdge.revision) leadEdge = edge;
    } else if (key === workerKey) {
      if (workerEdge === null || edge.revision > workerEdge.revision) workerEdge = edge;
    }
  }
  if (leadEdge !== null && leadEdge.parent !== null) return leadEdge;
  return workerEdge !== null && workerEdge.parent !== null ? workerEdge : null;
}

export function createLeadSupervisionAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly configValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<LeadSupervisionConfig | null>;
  /** The phase rows and labels show, which a client may smooth. Only freshness reads it. */
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly subscriptionAtom: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<LeadSupervisionSnapshot, unknown>>;
  /** Reads each environment's unexpired links. Without it no mirror counts and no linked thread opens. */
  readonly links?:
    | {
        /**
         * The connection as it is, never one smoothed for display: a mirror stops counting the
         * moment either of its ends stops answering.
         */
        readonly connectionPhaseAtom: (
          environmentId: EnvironmentId,
        ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
        readonly namesAtom: (target: {
          readonly environmentId: EnvironmentId;
          readonly input: Record<string, never>;
        }) => Atom.Atom<LinkNamesResult>;
      }
    | undefined;
}) {
  const environmentStateAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    let lastSnapshot: LeadSupervisionSnapshot | null = null;
    // When the real connection was last seen to drop. The stream keeps its last snapshot, still
    // `waiting` as any open stream is, until the next connection sends one: only a later one is live.
    let droppedAt = 0;
    let wasUp = true;
    return Atom.make((get): EnvironmentLeadSupervisionState => {
      const config = get(input.configValueAtom(environmentId));
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      const up = get(input.links?.connectionPhaseAtom(environmentId) ?? NO_PHASE) === "connected";
      // oxlint-disable-next-line effecttsgo/global-date -- `AsyncResult` timestamps come from `Date.now`.
      if (wasUp && !up) droppedAt = Date.now();
      wasUp = up;
      // Authoritative capability removal (config loaded without leadSupervision) clears stale data;
      // transient disconnect (config === null) retains lastSnapshot as stale.
      if (config !== null && !hasLeadSupervisionCapability(config)) {
        lastSnapshot = null;
        return {
          snapshot: EMPTY_LEAD_SUPERVISION_SNAPSHOT,
          freshness: "unavailable",
          supported: false,
          live: false,
        };
      }
      if (config === null) {
        return {
          snapshot: lastSnapshot ?? EMPTY_LEAD_SUPERVISION_SNAPSHOT,
          freshness: resolveEnvironmentFreshness({
            supported: lastSnapshot !== null,
            connectionPhase,
            hasCachedSnapshot: lastSnapshot !== null,
            subscriptionFailed: false,
          }),
          supported: lastSnapshot !== null,
          live: false,
        };
      }
      const result = get(input.subscriptionAtom({ environmentId, input: {} }));
      if (AsyncResult.isSuccess(result)) {
        lastSnapshot = filterAuthoritativeLeadSnapshot(environmentId, result.value);
      }
      // A snapshot that names its attempt also needs the stream to still be on that attempt.
      const attempt = AsyncResult.isSuccess(result) && attemptBySnapshot.get(result.value);
      const onAttempt = !attempt || attempt === get(streamAttemptAtom(environmentId));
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
        live: up && onAttempt && AsyncResult.isSuccess(result) && result.timestamp > droppedAt,
      };
    }).pipe(Atom.withLabel(`lead-supervision:environment:${environmentId}`));
  });

  const mergedSnapshotAtom = Atom.make((get): LeadSupervisionSnapshot => {
    const snapshots: LeadSupervisionSnapshot[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(environmentStateAtomFamily(environmentId));
      if (
        state.supported &&
        (state.snapshot.bindings.length > 0 || state.snapshot.edges.length > 0)
      ) {
        snapshots.push(state.snapshot);
      }
    }
    return mergeLeadSupervisionSnapshots(snapshots);
  }).pipe(Atom.withLabel("lead-supervision:merged-snapshot"));

  // What each mirror end said in this session. It lives only while `mirrorLinksAtom` has a
  // reader, so nothing verified for one mount vouches for the next.
  const linkSessionsAtom = Atom.make((get) => {
    const sessions = new Map<EnvironmentId, LinkSession>();
    get.addFinalizer(() => sessions.clear());
    return sessions;
  }).pipe(Atom.withLabel("lead-supervision:mirror-link-sessions"));
  // Nobody pushes a link made, revoked or expired elsewhere, so an environment's link names are
  // read again every 30 seconds while something here rests on them; a read still under way is
  // left to finish. Each tick also wakes the readers, so a mirror can drop an answer grown too
  // old. The timer is an atom of its own, so its readers rebuilding does not keep putting it off.
  const linkRecheckAtomFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): number => {
      const namesAtom = input.links?.namesAtom({ environmentId, input: {} });
      if (namesAtom === undefined) return 0;
      const { registry } = get;
      let ticks = 0;
      // oxlint-disable-next-line effecttsgo/global-timers -- Mirrors `Atom.withRefresh`, outside an Effect runtime.
      const timer = setInterval(() => {
        if (!registry.get(namesAtom).waiting) registry.refresh(namesAtom);
        ticks += 1;
        get.setSelf(ticks);
      }, LINK_NAMES_RECHECK_MS);
      get.addFinalizer(() => clearInterval(timer));
      return ticks;
    }).pipe(Atom.withLabel(`lead-supervision:link-names-recheck:${environmentId}`)),
  );
  const mirrorLinksAtom = Atom.make((get): LeadMirrorLinks => {
    const { links } = input;
    if (links === undefined) return NO_LEAD_MIRROR_LINKS;
    const sessions = get(linkSessionsAtom);
    const enabled = new Set(enabledEnvironmentIds(get(input.catalogValueAtom)));
    // An environment can answer only while it is enabled, offers links, is connected right now
    // and has sent a snapshot over that connection: records kept from a failed stream or from
    // an earlier connection are for showing as stale, never for acting on through a mirror.
    const answering = new Map<EnvironmentId, boolean>();
    const answers = (environmentId: EnvironmentId): boolean => {
      let answer = answering.get(environmentId);
      if (answer === undefined) {
        answer =
          enabled.has(environmentId) &&
          offersLinkedEnvironments(get(input.configValueAtom(environmentId))) &&
          get(environmentStateAtomFamily(environmentId)).live;
        answering.set(environmentId, answer);
      }
      return answer;
    };
    // Both ends of a mirror are asked, and neither unless both can answer.
    const asked = new Map<EnvironmentId, Atom.Atom<LinkNamesResult>>();
    for (const binding of get(mergedSnapshotAtom).bindings) {
      const target = binding.target.environmentId;
      const home = binding.lead.homeEnvironmentId;
      if (binding.state !== "active" || target === home || !answers(target) || !answers(home)) {
        continue;
      }
      for (const environmentId of [target, home]) {
        if (!asked.has(environmentId)) {
          asked.set(environmentId, links.namesAtom({ environmentId, input: {} }));
        }
      }
    }
    // An end that left the snapshot, was switched off or lost its connection or stream starts over.
    for (const environmentId of sessions.keys()) {
      if (!asked.has(environmentId)) sessions.delete(environmentId);
    }

    const next = new Map<EnvironmentId, ReadonlySet<EnvironmentId>>();
    // oxlint-disable-next-line effecttsgo/global-date -- `AsyncResult` timestamps come from `Date.now`.
    const now = Date.now();
    for (const [environmentId, namesAtom] of asked) {
      get(linkRecheckAtomFamily(environmentId));
      const names = get(namesAtom);
      const known = sessions.get(environmentId);
      const session: LinkSession = known ?? { startedAt: now, linked: null, verifiedAt: now };
      if (known === undefined) {
        sessions.set(environmentId, session);
        // An answer already on hand was read before this session, and another reader can have
        // kept it for hours. It is asked again rather than trusted.
        if (!names.waiting && !(AsyncResult.isSuccess(names) && names.timestamp >= now)) {
          rereadLinkNames(
            get.registry,
            namesAtom,
            () => sessions.get(environmentId) === session && session.linked === null,
          );
        }
      }
      if (!AsyncResult.isSuccess(names)) {
        session.linked = null;
      } else if (!names.waiting && names.timestamp >= session.startedAt) {
        const linked = new Set(names.value.links.map((link) => link.environmentId));
        if (!sameEnvironmentIds(session.linked, linked)) session.linked = linked;
        session.verifiedAt = names.timestamp;
      }
      // Otherwise a read is under way: what this session already verified stands until it
      // settles, but no longer than the age limit, so a read that hangs cannot hold a link up.
      if (session.linked !== null && now - session.verifiedAt > MIRROR_LINK_MAX_AGE_MS) {
        session.linked = null;
      }
      if (session.linked !== null) next.set(environmentId, session.linked);
    }
    if (next.size === 0) return NO_LEAD_MIRROR_LINKS;
    // An unchanged answer keeps its identity, so a re-read that changed nothing redraws nothing.
    const previous = Option.getOrUndefined(get.self<LeadMirrorLinks>());
    return previous !== undefined &&
      previous.size === next.size &&
      [...next].every(([environmentId, linked]) => previous.get(environmentId) === linked)
      ? previous
      : next;
  }).pipe(Atom.withLabel("lead-supervision:mirror-links"));

  // Whether this client can open a thread on `environmentId` from a thread on `via`: in place
  // on an environment it has saved, else read-only through a link `via` holds.
  const threadReachableAtomFamily = Atom.family((key: string) => {
    const [via, environmentId] = JSON.parse(key) as [EnvironmentId, EnvironmentId];
    return Atom.make((get): boolean => {
      if (via === environmentId || get(input.catalogValueAtom).entries.has(environmentId)) {
        return true;
      }
      const { links } = input;
      if (links === undefined || !offersLinkedEnvironments(get(input.configValueAtom(via)))) {
        return false;
      }
      const namesAtom = links.namesAtom({ environmentId: via, input: {} });
      // A link made or revoked elsewhere reaches a mounted reader at the next recheck.
      get(linkRecheckAtomFamily(via));
      const names = get(namesAtom);
      const linked =
        AsyncResult.isSuccess(names) &&
        names.value.links.some((link) => link.environmentId === environmentId);
      // A reader that first meets an environment the names lack does not wait for that recheck.
      if (!linked && !names.waiting && Option.isNone(get.self())) {
        let active = true;
        get.addFinalizer(() => {
          active = false;
        });
        rereadLinkNames(get.registry, namesAtom, () => active);
      }
      return linked;
    }).pipe(Atom.withLabel(`lead-supervision:thread-reachable:${key}`));
  });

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
    mirrorLinksAtom,
    threadReachableAtom: (target: {
      readonly via: EnvironmentId;
      readonly environmentId: EnvironmentId;
    }) => threadReachableAtomFamily(JSON.stringify([target.via, target.environmentId])),
    freshnessByEnvironmentAtom,
    activeLeadBindingAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? emptyBindingAtom : activeLeadBindingAtomFamily(threadKey(ref)),
    supervisorEdgeAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? emptyEdgeAtom : supervisorEdgeAtomFamily(threadKey(ref)),
  };
}
