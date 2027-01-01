import { CommandId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  LeadId,
  SYSTEM_ORCHESTRATOR_LEAD_ID,
  leadRefKey,
  sameLeadRef,
  supervisedSubjectKey,
  type LeadBinding,
  type LeadRef,
  type LeadRole,
  type LeadSupervisionErrorReason,
  type LeadSupervisionSnapshot,
  type LeadTarget,
  type SupervisedSubject,
  type SupervisionCommand,
  type SupervisionCommandResult,
  type SupervisionEdge,
} from "@t3tools/contracts/leadSupervision";
import {
  isInteractionModeAbove,
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { threadKey } from "./entities.ts";
import {
  findActiveBindingByLeadRef,
  findActiveLeadBindingForThread,
  latestBindingsByLeadKey,
  supervisionAttemptAtom,
  type EnvironmentLeadSupervisionState,
} from "./leadSupervision.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "./runtime.ts";

/**
 * Lead supervision controls for every client: what a thread's menu offers, the command each
 * choice sends, and an Undo rebuilt from the server's receipt and checked again when it is used.
 * The server stays the authority; every check here only keeps a refused command from being sent.
 */

/** What this client may do on one environment, read fresh each time it is asked. */
export interface LeadSupervisionAccess {
  /** The loaded config says `capabilities.leadSupervision`. */
  readonly supported: boolean;
  /** The session holds the scope `server.dispatchLeadSupervision` needs. */
  readonly permitted: boolean;
  /** The connection as it is, never one smoothed for display. */
  readonly connected: boolean;
  /** The managed ceiling the server applies to this caller, if any. */
  readonly maxRuntimeMode: RuntimeMode | undefined;
}

export type LeadSupervisionBlock =
  | "unsupported"
  | "forbidden"
  | "offline"
  | "caller-ceiling"
  | "parent-ceiling"
  /** The Undo was used, dismissed, replaced, or outlived the state it was made for. */
  | "expired"
  /** The server's records moved on since the receipt. */
  | "stale";

function leadSupervisionAccessBlock(
  access: LeadSupervisionAccess,
): "unsupported" | "forbidden" | "offline" | null {
  if (!access.supported) return "unsupported";
  if (!access.permitted) return "forbidden";
  return access.connected ? null : "offline";
}

/** What a control needs to know about a thread; null for one this client cannot see. */
export interface LeadSupervisionThread {
  readonly title: string;
  readonly projectId: LeadTarget["projectId"];
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** False for a thread the server refuses as a target: archived, deleted, moved away, or a provider's own subagent. */
  readonly eligible: boolean;
}

export type LeadSupervisionThreads = (ref: ScopedThreadRef) => LeadSupervisionThread | null;

export function leadSupervisionThread(
  shell:
    | {
        readonly title: string;
        readonly projectId: LeadTarget["projectId"];
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly archivedAt: string | null;
        readonly deletedAt: string | null;
        readonly handoff: { readonly state: string } | null;
        readonly lineage: { readonly relationshipToParent?: string | null | undefined };
        readonly source: { readonly creationSource?: string | undefined };
      }
    | null
    | undefined,
): LeadSupervisionThread | null {
  if (shell == null) return null;
  return {
    title: shell.title,
    projectId: shell.projectId,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    eligible:
      shell.archivedAt === null &&
      shell.deletedAt === null &&
      shell.handoff?.state !== "departed" &&
      !(
        shell.lineage.relationshipToParent === "subagent" &&
        shell.source.creationSource === "provider"
      ),
  };
}

type WithoutCommandId<T> = T extends unknown ? Omit<T, "commandId"> : never;
/** A supervision command before it is given the id it is sent under. */
export type SupervisionCommandDraft = WithoutCommandId<SupervisionCommand>;

/**
 * What a control asks for. Each carries the binding or edge the user was shown, so the command
 * is refused as stale if the server's records have moved on since the menu was drawn.
 */
export type LeadSupervisionRequest =
  | {
      readonly action: "bind";
      readonly environmentId: EnvironmentId;
      readonly role: LeadRole;
      readonly target: LeadTarget;
      /** The retired lead this thread last held under the same role, bound again in its place. */
      readonly restore: LeadBinding | null;
    }
  | {
      readonly action: "rotate";
      readonly environmentId: EnvironmentId;
      readonly binding: LeadBinding;
      /** Null rotates onto a thread made for it, a copy of the current one's settings. */
      readonly target: LeadTarget | null;
    }
  | {
      readonly action: "reparent";
      readonly environmentId: EnvironmentId;
      readonly child: SupervisedSubject;
      readonly from: Pick<SupervisionEdge, "parent" | "revision">;
      readonly parent: LeadRef | null;
    }
  | {
      readonly action: "retire";
      readonly environmentId: EnvironmentId;
      readonly binding: LeadBinding;
    };

const threadRefOf = (target: Pick<LeadTarget, "environmentId" | "threadId">): ScopedThreadRef => ({
  environmentId: target.environmentId,
  threadId: target.threadId,
});

/** The command a request sends. `newLeadId` names a lead bound for the first time. */
export function leadSupervisionCommandDraft(
  request: LeadSupervisionRequest,
  newLeadId: () => LeadId,
  freshTarget?: LeadTarget,
): SupervisionCommandDraft {
  switch (request.action) {
    case "bind":
      return {
        type: "lead.bind",
        lead: request.restore?.lead ?? {
          homeEnvironmentId: request.environmentId,
          leadId: newLeadId(),
        },
        role: request.role,
        expectedGeneration: request.restore?.generation ?? null,
        expectedThread: null,
        target: request.target,
      };
    case "rotate":
      return {
        type: "lead.bind",
        lead: request.binding.lead,
        role: request.binding.role,
        expectedGeneration: request.binding.generation,
        expectedThread: threadRefOf(request.binding.target),
        target: freshTarget ?? request.target ?? request.binding.target,
      };
    case "reparent":
      return {
        type: "supervision.reparent",
        child: request.child,
        expectedParent: request.from.parent,
        expectedRevision: request.from.revision,
        parent: request.parent,
      };
    case "retire":
      return {
        type: "lead.retire",
        lead: request.binding.lead,
        expectedGeneration: request.binding.generation,
      };
  }
}

function edgeOf(
  snapshot: LeadSupervisionSnapshot,
  subject: SupervisedSubject,
): SupervisionEdge | null {
  const key = supervisedSubjectKey(subject);
  let found: SupervisionEdge | null = null;
  for (const edge of snapshot.edges) {
    if (supervisedSubjectKey(edge.child) !== key) continue;
    if (found === null || edge.revision > found.revision) found = edge;
  }
  return found;
}

const directChildEdges = (snapshot: LeadSupervisionSnapshot, lead: LeadRef) =>
  snapshot.edges.filter((edge) => sameLeadRef(edge.parent, lead));

/**
 * The ceilings the server holds a command to, checked here first: no thread it touches runs
 * above the caller's managed mode, and no supervised thread runs above its lead's. A thread this
 * client cannot see is left for the server to judge.
 */
function leadSupervisionCeilingBlock(input: {
  readonly command: SupervisionCommandDraft;
  readonly snapshot: LeadSupervisionSnapshot;
  readonly threads: LeadSupervisionThreads;
  readonly maxRuntimeMode: RuntimeMode | undefined;
}): "caller-ceiling" | "parent-ceiling" | null {
  const { command, snapshot } = input;
  const modes = (target: LeadTarget | ScopedThreadRef | null | undefined) =>
    target == null ? null : input.threads(threadRefOf(target));
  const leadModes = (lead: LeadRef | null | undefined) =>
    lead == null ? null : modes(findActiveBindingByLeadRef(snapshot, lead)?.target);
  const subjectModes = (subject: SupervisedSubject) =>
    subject.kind === "worker" ? modes(subject) : leadModes(subject.lead);
  // Rotating or retiring a lead touches every thread it supervises directly.
  const childModes = (lead: LeadRef) =>
    directChildEdges(snapshot, lead).map((edge) => subjectModes(edge.child));
  const aboveCaller = (...touched: ReadonlyArray<LeadSupervisionThread | null>) =>
    touched.some(
      (thread) => thread !== null && isRuntimeModeAbove(thread.runtimeMode, input.maxRuntimeMode),
    );
  const aboveParent = (child: LeadSupervisionThread | null, parent: LeadSupervisionThread | null) =>
    child !== null &&
    parent !== null &&
    (isRuntimeModeAbove(child.runtimeMode, parent.runtimeMode) ||
      isInteractionModeAbove(child.interactionMode, parent.interactionMode));

  switch (command.type) {
    case "lead.bind": {
      const next = modes(command.target);
      const children = childModes(command.lead);
      if (aboveCaller(next, leadModes(command.lead), ...children)) return "caller-ceiling";
      const parent = leadModes(edgeOf(snapshot, { kind: "lead", lead: command.lead })?.parent);
      return aboveParent(next, parent) || children.some((child) => aboveParent(child, next))
        ? "parent-ceiling"
        : null;
    }
    case "supervision.reparent": {
      const child = subjectModes(command.child);
      const parent = leadModes(command.parent);
      if (aboveCaller(child, parent, leadModes(command.expectedParent))) return "caller-ceiling";
      return aboveParent(child, parent) ? "parent-ceiling" : null;
    }
    case "lead.retire":
      return aboveCaller(leadModes(command.lead), ...childModes(command.lead))
        ? "caller-ceiling"
        : null;
  }
}

/** A record the receipt says the server left behind. The Undo holds only until it is replaced. */
export type LeadSupervisionExpectation =
  | { readonly kind: "binding"; readonly binding: LeadBinding }
  | { readonly kind: "edge"; readonly edge: SupervisionEdge };

/**
 * How to reverse one committed command. Every step names the generation or revision the
 * receipt reported, so the server refuses it if anything changed in between.
 */
export interface LeadSupervisionUndoPlan {
  readonly environmentId: EnvironmentId;
  readonly steps: ReadonlyArray<SupervisionCommandDraft>;
  readonly expects: ReadonlyArray<LeadSupervisionExpectation>;
}

/**
 * Builds the reverse of a command from its receipt alone, never from what the client assumed:
 * bind is undone by retire, a rotation by rotating back, a reparent by the reverse reparent,
 * and retire by binding again and re-attaching each child it detached that `snapshot` does not
 * show as a retired lead. A replayed receipt describes an earlier commit, so it yields no plan.
 */
export function deriveLeadSupervisionUndoPlan(
  environmentId: EnvironmentId,
  command: SupervisionCommandDraft,
  receipt: SupervisionCommandResult,
  snapshot?: LeadSupervisionSnapshot,
): LeadSupervisionUndoPlan | null {
  if (receipt.replayed) return null;
  switch (command.type) {
    case "lead.bind": {
      const { binding, previousBinding } = receipt;
      if (
        binding === undefined ||
        binding.state !== "active" ||
        !sameLeadRef(binding.lead, command.lead)
      ) {
        return null;
      }
      const expects = [{ kind: "binding" as const, binding }];
      if (previousBinding == null) {
        return {
          environmentId,
          expects,
          steps: [
            { type: "lead.retire", lead: binding.lead, expectedGeneration: binding.generation },
          ],
        };
      }
      return {
        environmentId,
        expects,
        steps: [
          {
            type: "lead.bind",
            lead: binding.lead,
            role: binding.role,
            expectedGeneration: binding.generation,
            expectedThread: threadRefOf(binding.target),
            target: previousBinding.target,
          },
        ],
      };
    }
    case "lead.retire": {
      const { binding, previousBinding } = receipt;
      // A lead retired earlier keeps its edge, and the server refuses to attach it again. Left
      // in, it would stop the Undo before the workers after it.
      const detachedChildren = (receipt.detachedChildren ?? []).filter(
        (edge) =>
          edge.child.kind === "worker" ||
          snapshot === undefined ||
          findActiveBindingByLeadRef(snapshot, edge.child.lead) !== null,
      );
      if (
        binding === undefined ||
        binding.state !== "retired" ||
        previousBinding == null ||
        !sameLeadRef(binding.lead, command.lead)
      ) {
        return null;
      }
      return {
        environmentId,
        expects: [
          { kind: "binding", binding },
          ...detachedChildren.map((edge) => ({ kind: "edge" as const, edge })),
        ],
        steps: [
          {
            type: "lead.bind",
            lead: binding.lead,
            role: binding.role,
            expectedGeneration: binding.generation,
            expectedThread: null,
            target: previousBinding.target,
          },
          ...detachedChildren.map((edge): SupervisionCommandDraft => ({
            type: "supervision.reparent",
            child: edge.child,
            expectedParent: edge.parent,
            expectedRevision: edge.revision,
            parent: binding.lead,
            ownership: edge.ownership,
          })),
        ],
      };
    }
    case "supervision.reparent": {
      const { edge, previousEdge } = receipt;
      if (
        edge === undefined ||
        supervisedSubjectKey(edge.child) !== supervisedSubjectKey(command.child)
      ) {
        return null;
      }
      const parent = previousEdge?.parent ?? null;
      return {
        environmentId,
        expects: [{ kind: "edge", edge }],
        steps: [
          {
            type: "supervision.reparent",
            child: edge.child,
            expectedParent: edge.parent,
            expectedRevision: edge.revision,
            parent,
            ...(parent !== null && previousEdge != null
              ? { ownership: previousEdge.ownership }
              : {}),
          },
        ],
      };
    }
  }
}

/**
 * Whether the snapshot shows a record the plan was not built on. Generations and
 * revisions only grow, and a binding only goes from active to retired, so a snapshot at or
 * behind the receipt supersedes nothing: the stream has yet to catch up.
 */
function leadSupervisionPlanSuperseded(
  plan: LeadSupervisionUndoPlan,
  snapshot: LeadSupervisionSnapshot,
): boolean {
  // A bind is undone by retiring, which detaches every child. The lead had none when it was
  // bound, so any it has now was attached by someone else.
  if (
    plan.steps.some(
      (step) => step.type === "lead.retire" && directChildEdges(snapshot, step.lead).length > 0,
    )
  ) {
    return true;
  }
  const latest = latestBindingsByLeadKey(snapshot);
  return plan.expects.some((expected) => {
    if (expected.kind === "edge") {
      return (edgeOf(snapshot, expected.edge.child)?.revision ?? 0) > expected.edge.revision;
    }
    const seen = latest.get(leadRefKey(expected.binding.lead));
    if (seen === undefined) return false;
    return (
      seen.generation > expected.binding.generation ||
      (seen.generation === expected.binding.generation &&
        seen.state === "retired" &&
        expected.binding.state === "active")
    );
  });
}

const isStaleReason = (reason: string): boolean =>
  reason === "stale_binding" || reason === "stale_edge";

export type LeadSupervisionDispatchResult =
  | { readonly ok: true; readonly receipt: SupervisionCommandResult }
  | {
      readonly ok: false;
      readonly reason: LeadSupervisionErrorReason | "forbidden" | "unavailable";
      /** The server's own words, which stay in English. */
      readonly detail: string | null;
      /** No answer came back, so the server may have committed the command. */
      readonly outcomeUnknown?: boolean;
    };

/** What the engine reads and does. Every read is made when it is needed, never kept. */
export interface LeadSupervisionPorts {
  readonly access: (environmentId: EnvironmentId) => LeadSupervisionAccess;
  /** The environment's own snapshot, as its server last sent it. */
  readonly snapshot: (environmentId: EnvironmentId) => LeadSupervisionSnapshot;
  /** Names the connection the snapshot stream is on; a new one is a new session. */
  readonly session: (environmentId: EnvironmentId) => unknown;
  readonly threads: LeadSupervisionThreads;
  readonly dispatch: (
    environmentId: EnvironmentId,
    command: SupervisionCommand,
  ) => Promise<LeadSupervisionDispatchResult>;
  /** Asks the server for its records again, after it refused a command as stale. */
  readonly refresh: (environmentId: EnvironmentId) => void;
  /** Calls back whenever access, the session or the snapshot may have changed. */
  readonly watch: (environmentId: EnvironmentId, onChange: () => void) => () => void;
  readonly uuid: () => string;
  /** Makes a thread with `source`'s project and settings; null when it could not. */
  readonly createThread: (source: ScopedThreadRef) => Promise<ThreadId | null>;
  /**
   * Removes a thread this engine made and the server refused to bind. Never one a lead was
   * bound to: side chats and subagents opened there do not count as use, and would go with it.
   */
  readonly discardThread: (ref: ScopedThreadRef) => void;
  /** Runs `run` once after `ms` unless the returned stop is called first. Defaults to a timer. */
  readonly after?: (ms: number, run: () => void) => () => void;
}

/** How long an Undo stays on offer, also behind a notice nobody closes. */
export const LEAD_SUPERVISION_UNDO_MS = 30_000;

/** One chance to reverse a change. It is spent, dismissed or expired exactly once. */
export interface LeadSupervisionUndoOffer {
  readonly request: LeadSupervisionRequest;
}

export type LeadSupervisionOutcome =
  | {
      readonly status: "done";
      readonly undo: LeadSupervisionUndoOffer | null;
      readonly createdThread: ScopedThreadRef | null;
    }
  | { readonly status: "blocked"; readonly block: LeadSupervisionBlock }
  | {
      readonly status: "failed";
      readonly reason: LeadSupervisionErrorReason | "forbidden" | "unavailable";
      readonly detail: string | null;
      /** An Undo that reversed some of its steps before the server refused one. */
      readonly partial: boolean;
      /** The server may have made the change all the same. */
      readonly outcomeUnknown: boolean;
    };

interface ArmedUndo {
  readonly offer: LeadSupervisionUndoOffer;
  readonly plan: LeadSupervisionUndoPlan;
  readonly session: unknown;
  readonly stopWatching: () => void;
  readonly onExpire: (() => void) | undefined;
}

/**
 * Runs supervision requests and holds at most one Undo. The Undo is dropped, for good, when it
 * is used or dismissed, when another request starts, when its time runs out, when the
 * connection, the session, the capability or the permission is lost, and when the snapshot
 * shows a record it was not built on.
 */
export function createLeadSupervisionCommands(ports: LeadSupervisionPorts) {
  let armed: ArmedUndo | null = null;
  const after =
    ports.after ??
    ((ms, run) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- Controls call this outside an Effect runtime.
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });

  const disarm = (): ArmedUndo | null => {
    const held = armed;
    armed = null;
    held?.stopWatching();
    return held;
  };
  const expire = () => disarm()?.onExpire?.();

  const holds = (held: ArmedUndo): LeadSupervisionBlock | null => {
    const { environmentId } = held.plan;
    const block = leadSupervisionAccessBlock(ports.access(environmentId));
    if (block !== null) return block;
    if (ports.session(environmentId) !== held.session) return "expired";
    return leadSupervisionPlanSuperseded(held.plan, ports.snapshot(environmentId)) ? "stale" : null;
  };

  const ceiling = (environmentId: EnvironmentId, command: SupervisionCommandDraft) =>
    leadSupervisionCeilingBlock({
      command,
      snapshot: ports.snapshot(environmentId),
      threads: ports.threads,
      maxRuntimeMode: ports.access(environmentId).maxRuntimeMode,
    });

  const send = async (
    environmentId: EnvironmentId,
    command: SupervisionCommandDraft,
  ): Promise<LeadSupervisionDispatchResult> => {
    const result = await ports.dispatch(environmentId, {
      ...command,
      commandId: CommandId.make(ports.uuid()),
    } as SupervisionCommand);
    // The server's records are ahead of this client's, or may be. It reads them again and
    // stops there: the user decides what to do about the newer state.
    if (!result.ok && (isStaleReason(result.reason) || result.outcomeUnknown === true)) {
      ports.refresh(environmentId);
    }
    return result;
  };

  const failed = (
    result: Extract<LeadSupervisionDispatchResult, { ok: false }>,
    partial = false,
  ): LeadSupervisionOutcome => ({
    status: "failed",
    reason: result.reason,
    detail: result.detail,
    partial,
    outcomeUnknown: result.outcomeUnknown === true,
  });

  return {
    /** `onUndoExpired` is called if the Undo this returns stops being available unused. */
    run: async (
      request: LeadSupervisionRequest,
      onUndoExpired?: () => void,
    ): Promise<LeadSupervisionOutcome> => {
      expire();
      const { environmentId } = request;
      const block = leadSupervisionAccessBlock(ports.access(environmentId));
      if (block !== null) return { status: "blocked", block };
      const newLeadId = () => LeadId.make(`lead:${ports.uuid()}`);
      const planned = leadSupervisionCommandDraft(request, newLeadId);
      const plannedCeiling = ceiling(environmentId, planned);
      if (plannedCeiling !== null) return { status: "blocked", block: plannedCeiling };

      let command = planned;
      let createdThread: ScopedThreadRef | null = null;
      if (request.action === "rotate" && request.target === null) {
        const source = request.binding.target;
        const threadId = await ports.createThread(threadRefOf(source));
        if (threadId === null) return failed({ ok: false, reason: "unavailable", detail: null });
        createdThread = { environmentId: source.environmentId, threadId };
        command = leadSupervisionCommandDraft(request, newLeadId, { ...source, threadId });
      }

      const result = await send(environmentId, command);
      if (!result.ok) {
        // With no answer the lead may be bound to the new thread already: it stays.
        if (createdThread !== null && result.outcomeUnknown !== true) {
          ports.discardThread(createdThread);
        }
        return failed(result);
      }
      const plan = deriveLeadSupervisionUndoPlan(
        environmentId,
        command,
        result.receipt,
        ports.snapshot(environmentId),
      );
      if (plan === null) return { status: "done", undo: null, createdThread };

      // A later request replaces this Undo; one that finished while this ran is replaced here.
      expire();
      const offer: LeadSupervisionUndoOffer = { request };
      const check = () => {
        if (armed?.offer === offer && holds(armed) !== null) expire();
      };
      const stopWatch = ports.watch(environmentId, check);
      const stopTimer = after(LEAD_SUPERVISION_UNDO_MS, () => {
        if (armed?.offer === offer) expire();
      });
      armed = {
        offer,
        plan,
        session: ports.session(environmentId),
        stopWatching: () => {
          stopWatch();
          stopTimer();
        },
        onExpire: onUndoExpired,
      };
      check();
      return { status: "done", undo: armed === null ? null : offer, createdThread };
    },

    /**
     * Reverses the change behind `offer`, which is spent whatever happens. Access, ceilings and
     * the snapshot are read again now; nothing from when the offer was made is trusted.
     */
    undo: async (offer: LeadSupervisionUndoOffer): Promise<LeadSupervisionOutcome> => {
      if (armed?.offer !== offer) return { status: "blocked", block: "expired" };
      const held = disarm()!;
      const { environmentId, steps } = held.plan;
      const block = holds(held);
      if (block !== null) {
        if (block === "stale") ports.refresh(environmentId);
        return { status: "blocked", block };
      }
      for (const [index, step] of steps.entries()) {
        // Nothing watches while the steps run, so each reads access and the session for itself.
        const stepBlock =
          leadSupervisionAccessBlock(ports.access(environmentId)) ??
          (ports.session(environmentId) === held.session ? null : "expired") ??
          ceiling(environmentId, step);
        if (stepBlock !== null) {
          return index === 0
            ? { status: "blocked", block: stepBlock }
            : failed({ ok: false, reason: "unavailable", detail: null }, true);
        }
        const result = await send(environmentId, step);
        if (!result.ok) return failed(result, index > 0);
      }
      return { status: "done", undo: null, createdThread: null };
    },

    /** Drops `offer` unused, as when the notice that showed it goes away. */
    dismiss: (offer: LeadSupervisionUndoOffer): void => {
      if (armed?.offer === offer) disarm();
    },

    /** Whether `offer` can still be used. Once false it stays false. */
    isArmed: (offer: LeadSupervisionUndoOffer): boolean => armed?.offer === offer,
  };
}

export type LeadSupervisionCommands = ReturnType<typeof createLeadSupervisionCommands>;

/** One entry of a thread's supervision menu: a choice to send, or a list of leads to pick from. */
export interface LeadSupervisionMenuItem {
  /** Stable across renders, so a client can find the entry again when it is chosen. */
  readonly id: string;
  readonly label: string;
  readonly disabled: boolean;
  /** Why the entry is disabled. */
  readonly detail?: string;
  readonly destructive?: boolean;
  readonly request?: LeadSupervisionRequest;
  readonly children?: ReadonlyArray<LeadSupervisionMenuItem>;
}

function leadSupervisionBlockLabel(block: LeadSupervisionBlock, resolve: M = mSource) {
  switch (block) {
    case "unsupported":
      return resolve(msg("This environment does not support lead supervision."));
    case "forbidden":
      return resolve(msg("This connection cannot change lead supervision."));
    case "offline":
      return resolve(msg("Reconnect to this environment to change lead supervision."));
    case "caller-ceiling":
      return resolve(msg("This connection's access mode is lower than the thread's."));
    case "parent-ceiling":
      return resolve(msg("A supervised thread cannot have more access than its lead."));
    case "expired":
      return resolve(msg("Undo is no longer available."));
    case "stale":
      return resolve(msg("Lead supervision changed elsewhere, so nothing was changed here."));
  }
}

interface MenuContext {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LeadSupervisionSnapshot;
  readonly access: LeadSupervisionAccess;
  readonly threads: LeadSupervisionThreads;
  readonly hiddenThreadKeys?: ReadonlySet<string> | undefined;
  readonly resolve: M;
}

function menuItem(
  context: MenuContext,
  id: string,
  label: string,
  request: LeadSupervisionRequest,
  destructive = false,
): LeadSupervisionMenuItem {
  const block =
    leadSupervisionAccessBlock(context.access) ??
    leadSupervisionCeilingBlock({
      command: leadSupervisionCommandDraft(request, () => LeadId.make("lead:new")),
      snapshot: context.snapshot,
      threads: context.threads,
      maxRuntimeMode: context.access.maxRuntimeMode,
    });
  return {
    id,
    label,
    request,
    disabled: block !== null,
    ...(block === null ? {} : { detail: leadSupervisionBlockLabel(block, context.resolve) }),
    ...(destructive ? { destructive: true } : {}),
  };
}

/** A submenu of leads, or nothing when there is none to pick. */
function leadPicker(
  id: string,
  label: string,
  leads: ReadonlyArray<LeadSupervisionMenuItem>,
): ReadonlyArray<LeadSupervisionMenuItem> {
  return leads.length === 0
    ? []
    : [{ id, label, disabled: leads.every((lead) => lead.disabled), children: leads }];
}

/**
 * The leads a picker may name: bound to a thread on this machine, which rules out the mirror of
 * a lead that runs elsewhere, and not one a tag filter hides from the user.
 */
function activeLeads(context: MenuContext): ReadonlyArray<LeadBinding & { title: string }> {
  return [...latestBindingsByLeadKey(context.snapshot).values()]
    .filter(
      (binding) =>
        binding.state === "active" &&
        binding.lead.homeEnvironmentId === context.environmentId &&
        binding.target.environmentId === context.environmentId &&
        context.hiddenThreadKeys?.has(threadKey(threadRefOf(binding.target))) !== true,
    )
    .map((binding) => ({
      ...binding,
      title: context.threads(threadRefOf(binding.target))?.title ?? binding.lead.leadId,
    }))
    .sort(
      (left, right) =>
        left.title.localeCompare(right.title) || left.lead.leadId.localeCompare(right.lead.leadId),
    );
}

/** `lead` and every lead under it, none of which may become its parent. */
function leadSubtreeKeys(snapshot: LeadSupervisionSnapshot, lead: LeadRef): ReadonlySet<string> {
  const keys = new Set([leadRefKey(lead)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const edge of snapshot.edges) {
      if (edge.child.kind !== "lead" || edge.parent === null) continue;
      const key = leadRefKey(edge.child.lead);
      if (!keys.has(key) && keys.has(leadRefKey(edge.parent))) {
        keys.add(key);
        grew = true;
      }
    }
  }
  return keys;
}

/**
 * The supervision entries of one thread's menu, the same on every client. Empty where the
 * environment lacks the capability; otherwise each entry is disabled, with the reason, while
 * the connection, the permission or a mode ceiling stands in its way.
 */
export function deriveLeadSupervisionMenu(input: {
  readonly thread: ScopedThreadRef;
  /** The thread's own environment's records, or all environments' merged. */
  readonly snapshot: LeadSupervisionSnapshot;
  readonly access: LeadSupervisionAccess;
  readonly threads: LeadSupervisionThreads;
  /** Threads a tag filter hides; none of them is offered as a lead to pick. */
  readonly hiddenThreadKeys?: ReadonlySet<string> | undefined;
  readonly resolve?: M | undefined;
}): ReadonlyArray<LeadSupervisionMenuItem> {
  const resolve = input.resolve ?? mSource;
  const { thread, snapshot } = input;
  const environmentId = thread.environmentId;
  const self = input.threads(thread);
  if (!input.access.supported || self === null) return [];
  const context: MenuContext = { ...input, environmentId, resolve };
  const target: LeadTarget = { ...thread, projectId: self.projectId };
  const binding = findActiveLeadBindingForThread(snapshot, thread);
  const child: SupervisedSubject =
    binding === null ? { kind: "worker", ...target } : { kind: "lead", lead: binding.lead };
  const edge = edgeOf(snapshot, child);
  const from = { parent: edge?.parent ?? null, revision: edge?.revision ?? 0 };
  const leads = activeLeads(context);
  const barred =
    binding === null ? new Set<string>() : new Set(leadSubtreeKeys(snapshot, binding.lead));
  if (from.parent !== null) barred.add(leadRefKey(from.parent));
  const parents = leadPicker(
    "lead:adopt",
    resolve(msg({ context: "submenu of leads that can supervise this thread" })`Supervise under`),
    leads
      .filter(
        (lead) =>
          !barred.has(leadRefKey(lead.lead)) && !(binding?.role === "pm" && lead.role === "lead"),
      )
      .map((lead) =>
        menuItem(context, `lead:adopt:${leadRefKey(lead.lead)}`, lead.title, {
          action: "reparent",
          environmentId,
          child,
          from,
          parent: lead.lead,
        }),
      ),
  );
  const detach =
    from.parent === null
      ? []
      : [
          menuItem(context, "lead:detach", resolve(msg("Detach from lead")), {
            action: "reparent",
            environmentId,
            child,
            from,
            parent: null,
          }),
        ];

  if (binding !== null) {
    // Project dispatch binds the system orchestrator itself and never binds it again once it
    // is retired, so it is neither moved nor retired by hand.
    if (binding.lead.leadId === SYSTEM_ORCHESTRATOR_LEAD_ID) return [...parents, ...detach];
    return [
      menuItem(context, "lead:rotate-fresh", resolve(msg("Move lead to new thread")), {
        action: "rotate",
        environmentId,
        binding,
        target: null,
      }),
      ...parents,
      ...detach,
      menuItem(
        context,
        "lead:retire",
        resolve(msg("Retire lead")),
        { action: "retire", environmentId, binding },
        true,
      ),
    ];
  }
  if (from.parent !== null) return [...parents, ...detach];
  if (!self.eligible) return [];

  // A thread can have been several leads in turn. The one retired last is the one it was.
  const retired = (role: LeadRole) =>
    [...latestBindingsByLeadKey(snapshot).values()]
      .filter(
        (latest) =>
          latest.state === "retired" &&
          latest.role === role &&
          latest.lead.homeEnvironmentId === environmentId &&
          latest.target.environmentId === environmentId &&
          latest.target.threadId === thread.threadId,
      )
      .sort(
        (left, right) =>
          (right.retiredAt ?? "").localeCompare(left.retiredAt ?? "") ||
          right.generation - left.generation ||
          left.lead.leadId.localeCompare(right.lead.leadId),
      )[0] ?? null;
  const bind = (role: LeadRole, label: string) =>
    menuItem(context, `lead:bind:${role}`, label, {
      action: "bind",
      environmentId,
      role,
      target,
      restore: retired(role),
    });
  return [
    bind("lead", resolve(msg("Make lead"))),
    bind("pm", resolve(msg("Make project manager"))),
    ...leadPicker(
      "lead:takeover",
      resolve(msg({ context: "submenu of leads this thread can take over from" })`Take over lead`),
      leads
        .filter(
          (lead) =>
            lead.lead.leadId !== SYSTEM_ORCHESTRATOR_LEAD_ID &&
            lead.target.projectId === self.projectId,
        )
        .map((lead) =>
          menuItem(context, `lead:takeover:${leadRefKey(lead.lead)}`, lead.title, {
            action: "rotate",
            environmentId,
            binding: lead,
            target,
          }),
        ),
    ),
    ...parents,
  ];
}

/** Finds an entry by id, looking inside submenus too. */
export function findLeadSupervisionMenuItem(
  items: ReadonlyArray<LeadSupervisionMenuItem>,
  id: string,
): LeadSupervisionMenuItem | null {
  for (const item of items) {
    if (item.id === id) return item;
    const nested = item.children && findLeadSupervisionMenuItem(item.children, id);
    if (nested) return nested;
  }
  return null;
}

/**
 * What a lead's list of workers offers on one row: detaching a thread it supervises directly,
 * or supervising a subagent it started itself. Null for rows it has no say over. A subagent's
 * row knows nothing of supervision, so its binding and edge are read from the snapshot.
 */
export function deriveLeadWorkerRowAction(input: {
  readonly lead: LeadBinding | null;
  readonly row: {
    readonly ref: ScopedThreadRef | null;
    readonly parentLead: LeadRef | null;
    readonly leadBinding: LeadBinding | null;
    readonly ownership: string;
  };
  readonly snapshot: LeadSupervisionSnapshot;
  readonly access: LeadSupervisionAccess;
  readonly threads: LeadSupervisionThreads;
  readonly resolve?: M | undefined;
}): LeadSupervisionMenuItem | null {
  const resolve = input.resolve ?? mSource;
  const { lead, row, snapshot } = input;
  if (lead === null || !input.access.supported || row.ref === null) return null;
  const environmentId = lead.lead.homeEnvironmentId;
  const thread = input.threads(row.ref);
  const binding = row.leadBinding ?? findActiveLeadBindingForThread(snapshot, row.ref);
  if (
    thread === null ||
    lead.target.environmentId !== environmentId ||
    row.ref.environmentId !== environmentId ||
    (binding !== null && binding.lead.homeEnvironmentId !== environmentId)
  ) {
    return null;
  }
  const native = row.ownership === "native";
  const context: MenuContext = { ...input, environmentId, resolve };
  const child: SupervisedSubject =
    binding === null
      ? { kind: "worker", ...row.ref, projectId: thread.projectId }
      : { kind: "lead", lead: binding.lead };
  const edge = edgeOf(snapshot, child);
  const from = { parent: edge?.parent ?? null, revision: edge?.revision ?? 0 };
  if (sameLeadRef(from.parent, lead.lead)) {
    if (!native && !sameLeadRef(row.parentLead, lead.lead)) return null;
    return menuItem(
      context,
      "lead:row:detach",
      resolve(msg({ context: "verb, a lead stops supervising this thread" })`Detach`),
      { action: "reparent", environmentId, child, from, parent: null },
    );
  }
  if (!native || from.parent !== null || !thread.eligible) return null;
  // A subagent that is a lead itself follows the rules of the thread menu: no lead above the
  // one it answers to, and no project manager under a lead.
  if (
    binding !== null &&
    (leadSubtreeKeys(snapshot, binding.lead).has(leadRefKey(lead.lead)) ||
      (binding.role === "pm" && lead.role === "lead"))
  ) {
    return null;
  }
  return menuItem(
    context,
    "lead:row:adopt",
    resolve(msg({ context: "verb, a lead starts supervising this thread" })`Supervise`),
    { action: "reparent", environmentId, child, from, parent: lead.lead },
  );
}

/**
 * For worker lists whose subagent rows hold no control of their own: an entry that asks which
 * of the lead's subagents to start supervising, and one that asks which to detach. Each is
 * left out when it has none to offer.
 */
export function deriveLeadSubagentMenus(
  input: Omit<Parameters<typeof deriveLeadWorkerRowAction>[0], "row"> & {
    readonly subagents: ReadonlyArray<{ readonly ref: ScopedThreadRef; readonly title: string }>;
  },
): ReadonlyArray<LeadSupervisionMenuItem> {
  const resolve = input.resolve ?? mSource;
  const actions = input.subagents.flatMap(({ ref, title }) => {
    const row = { ref, parentLead: null, leadBinding: null, ownership: "native" };
    const action = deriveLeadWorkerRowAction({ ...input, row });
    return action === null ? [] : [{ ...action, id: `${action.id}:${ref.threadId}`, label: title }];
  });
  const asking = (id: string, label: string) =>
    leadPicker(
      id,
      label,
      actions.filter((action) => action.id.startsWith(`${id}:`)),
    );
  return [
    ...asking("lead:row:adopt", resolve(msg("Supervise a subagent…"))),
    ...asking("lead:row:detach", resolve(msg("Detach a subagent…"))),
  ];
}

function leadSupervisionDoneLabel(request: LeadSupervisionRequest, resolve: M = mSource) {
  switch (request.action) {
    case "bind":
      return request.role === "pm"
        ? resolve(msg("Thread is now a project manager"))
        : resolve(msg("Thread is now a lead"));
    case "rotate":
      return request.target === null
        ? resolve(msg("Lead moved to a new thread"))
        : resolve(msg("Lead moved to this thread"));
    case "reparent":
      if (request.parent === null) return resolve(msg("Detached from lead"));
      return request.from.parent === null
        ? resolve(msg("Now supervised by lead"))
        : resolve(msg("Moved to another lead"));
    case "retire":
      return resolve(msg("Lead retired"));
  }
}

/** The title and detail of a notice for a request that did not go through. */
function leadSupervisionFailureLabel(
  outcome: Exclude<LeadSupervisionOutcome, { status: "done" }>,
  resolve: M = mSource,
): { readonly title: string; readonly description: string | null } {
  if (outcome.status === "blocked") {
    return outcome.block === "expired" || outcome.block === "stale"
      ? { title: leadSupervisionBlockLabel(outcome.block, resolve), description: null }
      : {
          title: resolve(msg("Could not change lead supervision")),
          description: leadSupervisionBlockLabel(outcome.block, resolve),
        };
  }
  if (outcome.outcomeUnknown) {
    return {
      title: resolve(msg("The server did not answer")),
      description: resolve(
        msg("The lead supervision change may have been made. Check before trying again."),
      ),
    };
  }
  // Part of the reversal stands, so none of the reasons below, which say nothing changed, fit.
  if (outcome.partial) {
    return { title: resolve(msg("Undo stopped partway")), description: outcome.detail };
  }
  const title = resolve(msg("Could not change lead supervision"));
  switch (outcome.reason) {
    case "stale_binding":
    case "stale_edge":
      return { title, description: leadSupervisionBlockLabel("stale", resolve) };
    case "forbidden":
      return { title, description: leadSupervisionBlockLabel("forbidden", resolve) };
    case "cycle":
      return { title, description: resolve(msg("A lead cannot supervise itself.")) };
    case "target_unavailable":
      return {
        title,
        description: resolve(msg("That thread is not available for lead supervision.")),
      };
    default:
      return { title, description: outcome.detail };
  }
}

/** Where a client shows a choice among leads and the notice that follows a change. */
export interface LeadSupervisionSurface {
  readonly resolve: M;
  /** Asks which entry of a submenu; resolves -1 for none. */
  readonly choose: (title: string, options: ReadonlyArray<string>) => Promise<number>;
  /** Shows a notice and returns a way to take it down early. */
  readonly notify: (notice: LeadSupervisionNotice) => () => void;
}

export interface LeadSupervisionNotice {
  readonly tone: "success" | "error";
  readonly message: string;
  readonly description?: string;
  /** Present while the change can be reversed. */
  readonly undo?: () => void;
  /** The client calls this when the notice leaves the screen, however it does. */
  readonly onClose?: () => void;
}

/**
 * Carries one menu entry through: the pick among leads if it is a submenu, the command, and a
 * notice with Undo. The notice comes down the moment its Undo stops being available.
 */
export async function performLeadSupervisionMenuItem(
  commands: LeadSupervisionCommands,
  item: LeadSupervisionMenuItem,
  surface: LeadSupervisionSurface,
): Promise<LeadSupervisionOutcome | null> {
  let leaf = item;
  while (leaf.children !== undefined) {
    const choices = leaf.children.filter((entry) => !entry.disabled);
    const picked = await surface.choose(
      leaf.label,
      choices.map((entry) => entry.label),
    );
    const next = choices[picked];
    if (next === undefined) return null;
    leaf = next;
  }
  const { request } = leaf;
  if (leaf.disabled || request === undefined) return null;

  const fail = (outcome: Exclude<LeadSupervisionOutcome, { status: "done" }>) => {
    const { title, description } = leadSupervisionFailureLabel(outcome, surface.resolve);
    surface.notify({
      tone: "error",
      message: title,
      ...(description === null ? {} : { description }),
    });
  };
  let takeDown: (() => void) | undefined;
  const outcome = await commands.run(request, () => takeDown?.());
  if (outcome.status !== "done") {
    fail(outcome);
    return outcome;
  }
  const offer = outcome.undo !== null && commands.isArmed(outcome.undo) ? outcome.undo : null;
  const message = leadSupervisionDoneLabel(request, surface.resolve);
  if (offer === null) {
    surface.notify({ tone: "success", message });
    return outcome;
  }
  takeDown = surface.notify({
    tone: "success",
    message,
    undo: () => {
      // The offer is spent as this starts, so taking the notice down dismisses nothing.
      const undoing = commands.undo(offer);
      takeDown?.();
      void undoing.then((undone) => {
        if (undone.status !== "done") return fail(undone);
        surface.notify({
          tone: "success",
          message: surface.resolve(msg("Lead supervision change undone")),
        });
      });
    },
    onClose: () => commands.dismiss(offer),
  });
  return outcome;
}

interface LeadSupervisionControlsInput {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly configValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "environment" | "managedPolicy"> | null>;
  /**
   * The connection as it is. A phase smoothed for display reads connected across a drop, and
   * would keep an Undo alive into the next session.
   */
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly environmentStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentLeadSupervisionState>;
  readonly subscriptionAtom: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<unknown>;
  readonly dispatchCommand: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: SupervisionCommand },
    SupervisionCommandResult,
    unknown
  > & { readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean> };
  readonly orchestrationCommand: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: OrchestrationV2Command },
    unknown,
    unknown
  >;
  readonly threadShell: (ref: ScopedThreadRef) => EnvironmentThreadShell | null;
  readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
  readonly uuid: () => string;
  readonly creationSource: "web" | "mobile";
}

function dispatchFailure(error: unknown): Extract<LeadSupervisionDispatchResult, { ok: false }> {
  const tagged = error as { readonly _tag?: unknown; readonly reason?: unknown } | null;
  const detail = error instanceof Error && error.message !== "" ? error.message : null;
  if (tagged?._tag === "LeadSupervisionError" && typeof tagged.reason === "string") {
    return { ok: false, reason: tagged.reason as LeadSupervisionErrorReason, detail };
  }
  return tagged?._tag === "EnvironmentAuthorizationError"
    ? { ok: false, reason: "forbidden", detail: null }
    : { ok: false, reason: "unavailable", detail: null };
}

/** The engine wired to a client's atoms, with the access atom its controls gate on. */
export function createLeadSupervisionControls(input: LeadSupervisionControlsInput) {
  const { registry } = input;
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): LeadSupervisionAccess => {
      const config = get(input.configValueAtom(environmentId));
      return {
        supported: config?.environment.capabilities.leadSupervision === true,
        permitted: get(input.dispatchCommand.permissionAtom(environmentId)),
        connected: get(input.connectionPhaseAtom(environmentId)) === "connected",
        maxRuntimeMode: config?.managedPolicy?.limits?.maxRuntimeMode,
      };
    }).pipe(Atom.withLabel(`lead-supervision:access:${environmentId}`)),
  );
  const threads: LeadSupervisionThreads = (ref) => leadSupervisionThread(input.threadShell(ref));
  const orchestrate = (environmentId: EnvironmentId, command: OrchestrationV2Command) =>
    runAtomCommand(
      registry,
      input.orchestrationCommand,
      { environmentId, input: command },
      { reportFailure: false },
    );

  const commands = createLeadSupervisionCommands({
    access: (environmentId) => registry.get(accessAtom(environmentId)),
    snapshot: (environmentId) => registry.get(input.environmentStateAtom(environmentId)).snapshot,
    session: (environmentId) => registry.get(supervisionAttemptAtom(environmentId)),
    threads,
    uuid: input.uuid,
    refresh: (environmentId) =>
      registry.refresh(input.subscriptionAtom({ environmentId, input: {} })),
    watch: (environmentId, onChange) => {
      const stops = [
        registry.subscribe(accessAtom(environmentId), onChange),
        registry.subscribe(supervisionAttemptAtom(environmentId), onChange),
        registry.subscribe(input.environmentStateAtom(environmentId), onChange),
      ];
      return () => stops.forEach((stop) => stop());
    },
    dispatch: async (environmentId, command) => {
      const result = await runAtomCommand(
        registry,
        input.dispatchCommand,
        { environmentId, input: command },
        { reportFailure: false },
      );
      if (result._tag === "Success") return { ok: true, receipt: result.value };
      return {
        ...dispatchFailure(squashAtomCommandFailure(result)),
        outcomeUnknown: isAtomCommandOutcomeUnknown(result),
      };
    },
    createThread: async (source) => {
      const shell = input.threadShell(source)?.source;
      if (shell === undefined) return null;
      const threadId = ThreadId.make(input.uuid());
      const result = await orchestrate(source.environmentId, {
        type: "thread.create",
        commandId: CommandId.make(input.uuid()),
        createdBy: "user",
        creationSource: input.creationSource,
        threadId,
        projectId: shell.projectId,
        title: shell.title,
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        branch: shell.branch,
        worktreePath: shell.worktreePath,
        // Left out, the new thread would take the project's tools back, also ones turned off.
        ...(shell.toolOverrides === undefined ? {} : { toolOverrides: shell.toolOverrides }),
      });
      return result._tag === "Success" ? threadId : null;
    },
    discardThread: (ref) =>
      void orchestrate(ref.environmentId, {
        type: "thread.delete",
        commandId: CommandId.make(input.uuid()),
        threadId: ref.threadId,
        onlyIfUnused: true,
      }),
  });

  /** Whether a client shows its supervision entry at all, and whether it can be used. */
  const availabilityAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get) => {
      if (environmentId === null) return "hidden";
      const block = leadSupervisionAccessBlock(get(accessAtom(environmentId)));
      return block === null ? "enabled" : block === "unsupported" ? "hidden" : "disabled";
    }),
  );
  /** A thread's entries as of now, for menus built when they open. */
  const menu = (thread: ScopedThreadRef, resolve: M) =>
    deriveLeadSupervisionMenu({
      thread,
      snapshot: registry.get(input.environmentStateAtom(thread.environmentId)).snapshot,
      access: registry.get(accessAtom(thread.environmentId)),
      threads,
      hiddenThreadKeys: registry.get(input.hiddenThreadKeysAtom),
      resolve,
    });
  const perform = (item: LeadSupervisionMenuItem, surface: LeadSupervisionSurface) =>
    performLeadSupervisionMenuItem(commands, item, surface);
  /** For clients whose menus do not nest: asks which entry, then carries it through. */
  const open = async (thread: ScopedThreadRef, surface: LeadSupervisionSurface) => {
    const children = menu(thread, surface.resolve);
    const label = surface.resolve(msg("Lead supervision"));
    if (children.length > 0 && !children.every((entry) => entry.disabled)) {
      return perform({ id: "lead", label, disabled: false, children }, surface);
    }
    // No entries at all is the thread's doing, an archived one say, wherever the environment
    // has the capability.
    const description =
      children[0]?.detail ??
      (registry.get(accessAtom(thread.environmentId)).supported
        ? surface.resolve(msg("That thread is not available for lead supervision."))
        : leadSupervisionBlockLabel("unsupported", surface.resolve));
    surface.notify({ tone: "error", message: label, description });
    return null;
  };

  return { ...commands, accessAtom, availabilityAtom, threads, menu, perform, open };
}

export type LeadSupervisionControls = ReturnType<typeof createLeadSupervisionControls>;
