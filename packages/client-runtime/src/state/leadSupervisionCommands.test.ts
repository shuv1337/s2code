import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  LeadId,
  SYSTEM_ORCHESTRATOR_LEAD_ID,
  type LeadBinding,
  type LeadRef,
  type LeadSupervisionSnapshot,
  type SupervisedSubject,
  type SupervisionCommand,
  type SupervisionCommandResult,
  type SupervisionEdge,
} from "@t3tools/contracts/leadSupervision";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { threadKey } from "./entities.ts";
import { supervisionAttemptAtom } from "./leadSupervision.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createLeadSupervisionCommands,
  createLeadSupervisionControls,
  deriveLeadSubagentMenus,
  deriveLeadSupervisionMenu,
  deriveLeadSupervisionUndoPlan,
  deriveLeadWorkerRowAction,
  findLeadSupervisionMenuItem,
  LEAD_SUPERVISION_UNDO_MS,
  leadSupervisionCommandDraft,
  performLeadSupervisionMenuItem,
  type LeadSupervisionAccess,
  type LeadSupervisionDispatchResult,
  type LeadSupervisionNotice,
  type LeadSupervisionOutcome,
  type LeadSupervisionRequest,
  type LeadSupervisionThread,
  type LeadSupervisionUndoOffer,
} from "./leadSupervisionCommands.ts";

const ENV = EnvironmentId.make("env-a");
const PROJECT = ProjectId.make("project-1");
const NOW = IsoDateTime.make("2026-12-31T00:00:00.000Z");
const FULL_ACCESS: LeadSupervisionAccess = {
  supported: true,
  permitted: true,
  connected: true,
  maxRuntimeMode: undefined,
};

const ref = (threadId: string): ScopedThreadRef => ({
  environmentId: ENV,
  threadId: ThreadId.make(threadId),
});
const target = (threadId: string) => ({ ...ref(threadId), projectId: PROJECT });
const leadRef = (leadId: string): LeadRef => ({
  homeEnvironmentId: ENV,
  leadId: LeadId.make(leadId),
});
const binding = (
  leadId: string,
  threadId: string,
  generation = 1,
  extra: Partial<LeadBinding> = {},
): LeadBinding => ({
  lead: leadRef(leadId),
  role: "lead",
  target: target(threadId),
  generation: PositiveInt.make(generation),
  state: "active",
  boundAt: NOW,
  ...extra,
});
const worker = (threadId: string): SupervisedSubject => ({ kind: "worker", ...target(threadId) });
const edge = (
  child: SupervisedSubject,
  parent: LeadRef | null,
  revision: number,
  extra: Partial<SupervisionEdge> = {},
): SupervisionEdge => ({
  child,
  parent,
  revision: NonNegativeInt.make(revision),
  ownership: "adopted",
  changedAt: NOW,
  ...extra,
});
const receipt = (fields: Partial<SupervisionCommandResult>): SupervisionCommandResult => ({
  commandId: "ignored" as never,
  replayed: false,
  ...fields,
});

const PM = binding("lead:pm", "pm-thread", 3, { role: "pm" });
const S2 = binding("lead:s2", "s2-thread", 2);

function harness(initial: Partial<LeadSupervisionSnapshot> = {}) {
  const state = {
    access: FULL_ACCESS,
    snapshot: { bindings: [], edges: [], ...initial } as LeadSupervisionSnapshot,
    session: {} as unknown,
    modes: new Map<string, Partial<LeadSupervisionThread>>(),
    replies: [] as Array<LeadSupervisionDispatchResult>,
    sent: [] as Array<SupervisionCommand>,
    refreshed: 0,
    created: [] as Array<ScopedThreadRef>,
    watchers: new Set<() => void>(),
    timers: new Set<{ readonly ms: number; readonly run: () => void }>(),
    hidden: new Set<string>(),
    /** Runs as each command reaches the server. */
    onSend: () => {},
    ids: 0,
  };
  const threads = (at: ScopedThreadRef): LeadSupervisionThread => ({
    title: at.threadId,
    projectId: PROJECT,
    runtimeMode: "full-access",
    interactionMode: "default",
    eligible: true,
    ...state.modes.get(at.threadId),
  });
  const commands = createLeadSupervisionCommands({
    access: () => state.access,
    snapshot: () => state.snapshot,
    session: () => state.session,
    threads,
    uuid: () => `id-${++state.ids}`,
    refresh: () => void (state.refreshed += 1),
    watch: (_environmentId, onChange) => {
      state.watchers.add(onChange);
      return () => void state.watchers.delete(onChange);
    },
    after: (ms, run) => {
      const timer = { ms, run };
      state.timers.add(timer);
      return () => void state.timers.delete(timer);
    },
    dispatch: async (_environmentId, command) => {
      state.sent.push(command);
      state.onSend();
      return state.replies.shift() ?? { ok: false, reason: "unavailable", detail: null };
    },
    createThread: async (source) => {
      state.created.push(source);
      return ThreadId.make("fresh-thread");
    },
  });
  return {
    state,
    threads,
    commands,
    reply: (fields: Partial<SupervisionCommandResult>) =>
      state.replies.push({ ok: true, receipt: receipt(fields) }),
    refuse: (reason: Extract<LeadSupervisionDispatchResult, { ok: false }>["reason"]) =>
      state.replies.push({ ok: false, reason, detail: null }),
    /** The connection dropped before the server's answer arrived. */
    loseAnswer: () =>
      state.replies.push({ ok: false, reason: "unavailable", detail: null, outcomeUnknown: true }),
    /** Something the engine watches changed. */
    change: (change: () => void) => {
      change();
      for (const watcher of state.watchers) watcher();
    },
    menu: (threadId: string) =>
      deriveLeadSupervisionMenu({
        thread: ref(threadId),
        snapshot: state.snapshot,
        access: state.access,
        threads,
        hiddenThreadKeys: state.hidden,
      }),
  };
}

type Harness = ReturnType<typeof harness>;

/** The Undo a finished request offered. */
function offerOf(outcome: LeadSupervisionOutcome | null): LeadSupervisionUndoOffer {
  if (outcome?.status !== "done" || outcome.undo === null) throw new Error("no Undo offered");
  return outcome.undo;
}

const retire: LeadSupervisionRequest = { action: "retire", environmentId: ENV, binding: S2 };
const rotate: LeadSupervisionRequest = {
  action: "rotate",
  environmentId: ENV,
  binding: S2,
  target: target("next-thread"),
};
const rotated = { binding: binding("lead:s2", "next-thread", 3), previousBinding: S2 };

describe("receipt-derived Undo plans", () => {
  const plan = (
    request: LeadSupervisionRequest,
    fields: Partial<SupervisionCommandResult>,
    snapshot?: LeadSupervisionSnapshot,
  ) =>
    deriveLeadSupervisionUndoPlan(
      ENV,
      leadSupervisionCommandDraft(request, () => LeadId.make("lead:new")),
      receipt(fields),
      snapshot,
    );

  it("undoes a bind by retiring the generation the server reported", () => {
    const bind: LeadSupervisionRequest = {
      action: "bind",
      environmentId: ENV,
      role: "pm",
      target: target("thread-1"),
      restore: null,
    };
    expect(leadSupervisionCommandDraft(bind, () => LeadId.make("lead:new"))).toEqual({
      type: "lead.bind",
      lead: leadRef("lead:new"),
      role: "pm",
      expectedGeneration: null,
      expectedThread: null,
      target: target("thread-1"),
    });
    // The server answered generation 4, whatever the client expected.
    const bound = binding("lead:new", "thread-1", 4, { role: "pm" });
    expect(plan(bind, { binding: bound, previousBinding: null })?.steps).toEqual([
      { type: "lead.retire", lead: leadRef("lead:new"), expectedGeneration: 4 },
    ]);
  });

  it("binds a thread's retired lead again under its last generation", () => {
    const retired = binding("lead:s2", "s2-thread", 2, { state: "retired" });
    expect(
      leadSupervisionCommandDraft(
        { action: "bind", environmentId: ENV, role: "lead", target: S2.target, restore: retired },
        () => LeadId.make("lead:new"),
      ),
    ).toMatchObject({ lead: S2.lead, expectedGeneration: 2, expectedThread: null });
  });

  it("undoes a rotation g to g+1 by rotating g+1 to g+2, back onto the old thread", () => {
    expect(leadSupervisionCommandDraft(rotate, () => LeadId.make("x"))).toMatchObject({
      expectedGeneration: 2,
      expectedThread: ref("s2-thread"),
      target: target("next-thread"),
    });
    expect(plan(rotate, rotated)?.steps).toEqual([
      {
        type: "lead.bind",
        lead: S2.lead,
        role: "lead",
        expectedGeneration: 3,
        expectedThread: ref("next-thread"),
        target: S2.target,
      },
    ]);
  });

  it("undoes a reparent with the parent and revision the receipt names", () => {
    const adopt: LeadSupervisionRequest = {
      action: "reparent",
      environmentId: ENV,
      child: worker("w1"),
      from: { parent: null, revision: NonNegativeInt.make(0) },
      parent: S2.lead,
    };
    // Adopt, with no edge before it: the reverse detaches.
    expect(
      plan(adopt, { edge: edge(worker("w1"), S2.lead, 1), previousEdge: null })?.steps,
    ).toEqual([
      {
        type: "supervision.reparent",
        child: worker("w1"),
        expectedParent: S2.lead,
        expectedRevision: 1,
        parent: null,
      },
    ]);
    // A move from the PM to s2: the reverse moves back and keeps how the PM came to own it.
    expect(
      plan(
        { ...adopt, from: { parent: PM.lead, revision: NonNegativeInt.make(4) } },
        {
          edge: edge(worker("w1"), S2.lead, 5),
          previousEdge: edge(worker("w1"), PM.lead, 4, { ownership: "spawned" }),
        },
      )?.steps,
    ).toEqual([
      {
        type: "supervision.reparent",
        child: worker("w1"),
        expectedParent: S2.lead,
        expectedRevision: 5,
        parent: PM.lead,
        ownership: "spawned",
      },
    ]);
  });

  it("undoes a retire by binding again, then re-attaching each child it detached", () => {
    const steps = plan(retire, {
      binding: { ...S2, state: "retired", retiredAt: NOW },
      previousBinding: S2,
      detachedChildren: [
        edge(worker("w1"), null, 7, { previousParent: S2.lead, ownership: "spawned" }),
        edge({ kind: "lead", lead: leadRef("lead:sub") }, null, 2, { previousParent: S2.lead }),
      ],
    })?.steps;
    expect(steps).toEqual([
      {
        type: "lead.bind",
        lead: S2.lead,
        role: "lead",
        expectedGeneration: 2,
        expectedThread: null,
        target: S2.target,
      },
      {
        type: "supervision.reparent",
        child: worker("w1"),
        expectedParent: null,
        expectedRevision: 7,
        parent: S2.lead,
        ownership: "spawned",
      },
      {
        type: "supervision.reparent",
        child: { kind: "lead", lead: leadRef("lead:sub") },
        expectedParent: null,
        expectedRevision: 2,
        parent: S2.lead,
        ownership: "adopted",
      },
    ]);
  });

  it("leaves a child lead that was retired earlier out of a retire's Undo", () => {
    const gone = binding("lead:gone", "gone-thread", 1, { state: "retired" });
    const kept = binding("lead:kept", "kept-thread");
    const steps = plan(
      retire,
      {
        binding: { ...S2, state: "retired", retiredAt: NOW },
        previousBinding: S2,
        detachedChildren: [
          edge({ kind: "lead", lead: gone.lead }, null, 3),
          edge({ kind: "lead", lead: kept.lead }, null, 5),
          edge(worker("w1"), null, 7),
        ],
      },
      { bindings: [gone, kept], edges: [] },
    )?.steps;
    // The server would refuse the retired lead, and the worker after it would stay detached.
    expect(steps?.slice(1).map((step) => "child" in step && step.child)).toEqual([
      { kind: "lead", lead: kept.lead },
      worker("w1"),
    ]);
  });

  it("builds no plan from a replayed receipt or one for another subject", () => {
    expect(plan(rotate, { ...rotated, replayed: true })).toBeNull();
    expect(plan(rotate, { binding: binding("lead:other", "next-thread", 3) })).toBeNull();
    expect(plan(retire, { binding: S2, previousBinding: S2 })).toBeNull();
    expect(plan(retire, {})).toBeNull();
  });
});

describe("running a request", () => {
  it.each([
    ["unsupported", { supported: false }],
    ["forbidden", { permitted: false }],
    ["offline", { connected: false }],
  ] as const)("sends nothing while %s", async (block, lacking) => {
    const h = harness({ bindings: [S2] });
    h.state.access = { ...FULL_ACCESS, ...lacking };
    expect(await h.commands.run(retire)).toEqual({ status: "blocked", block });
    expect(h.state.sent).toEqual([]);
  });

  it("sends nothing past a mode ceiling", async () => {
    const h = harness({ bindings: [PM, S2], edges: [edge(worker("w1"), S2.lead, 1)] });
    // The caller is capped below the thread it would touch.
    h.state.access = { ...FULL_ACCESS, maxRuntimeMode: "auto" };
    expect(await h.commands.run(retire)).toEqual({ status: "blocked", block: "caller-ceiling" });
    h.state.access = FULL_ACCESS;
    // A worker may not run above the lead that adopts it.
    h.state.modes.set("s2-thread", { runtimeMode: "auto" });
    const adopt: LeadSupervisionRequest = {
      action: "reparent",
      environmentId: ENV,
      child: worker("w2"),
      from: { parent: null, revision: NonNegativeInt.make(0) },
      parent: S2.lead,
    };
    expect(await h.commands.run(adopt)).toEqual({ status: "blocked", block: "parent-ceiling" });
    // A lead may not rotate onto a thread narrower than a worker it keeps.
    h.state.modes.set("s2-thread", {});
    h.state.modes.set("next-thread", { interactionMode: "plan" });
    expect(await h.commands.run(rotate)).toEqual({ status: "blocked", block: "parent-ceiling" });
    expect(h.state.sent).toEqual([]);
  });

  it("holds the threads a lead supervises to the caller's ceiling too", async () => {
    const h = harness({ bindings: [S2], edges: [edge(worker("w1"), S2.lead, 1)] });
    // The lead and the thread it would move to are within the caller's mode; its worker is not.
    h.state.access = { ...FULL_ACCESS, maxRuntimeMode: "auto" };
    h.state.modes.set("s2-thread", { runtimeMode: "auto" });
    h.state.modes.set("next-thread", { runtimeMode: "auto" });
    expect(await h.commands.run(retire)).toEqual({ status: "blocked", block: "caller-ceiling" });
    expect(await h.commands.run(rotate)).toEqual({ status: "blocked", block: "caller-ceiling" });
    h.state.modes.set("w1", { runtimeMode: "auto" });
    h.refuse("cycle");
    expect(await h.commands.run(retire)).toMatchObject({ status: "failed" });
    expect(h.state.sent).toHaveLength(1);
  });

  it("reads the server's records again after a stale refusal, and sends nothing more", async () => {
    const h = harness({ bindings: [S2] });
    h.refuse("stale_binding");
    expect(await h.commands.run(retire)).toMatchObject({
      status: "failed",
      reason: "stale_binding",
    });
    expect(h.state.sent).toHaveLength(1);
    expect(h.state.refreshed).toBe(1);
  });

  it("rotates onto a thread made for it, and back again on Undo", async () => {
    const h = harness({ bindings: [S2] });
    const fresh: LeadSupervisionRequest = { ...rotate, target: null };
    h.refuse("target_unavailable");
    expect(await h.commands.run(fresh)).toMatchObject({ status: "failed" });
    expect(h.state.created).toEqual([ref("s2-thread")]);

    h.reply({ binding: binding("lead:s2", "fresh-thread", 3), previousBinding: S2 });
    const done = await h.commands.run(fresh);
    expect(h.state.sent.at(-1)).toMatchObject({
      expectedGeneration: 2,
      expectedThread: ref("s2-thread"),
      target: target("fresh-thread"),
    });
    expect(done).toMatchObject({ status: "done", createdThread: ref("fresh-thread") });
    h.reply({ binding: binding("lead:s2", "s2-thread", 4) });
    expect(await h.commands.undo(offerOf(done))).toMatchObject({ status: "done" });
    expect(h.state.sent.at(-1)).toMatchObject({
      expectedThread: ref("fresh-thread"),
      target: S2.target,
    });
  });

  it("reads the records again when the server's answer to a rotation is lost", async () => {
    const h = harness({ bindings: [S2] });
    h.loseAnswer();
    expect(await h.commands.run({ ...rotate, target: null })).toMatchObject({
      status: "failed",
      outcomeUnknown: true,
    });
    expect(h.state.refreshed).toBe(1);
  });
});

describe("Undo", () => {
  async function armed(h = harness({ bindings: [S2] })) {
    h.reply(rotated);
    const expired = vi.fn();
    const offer = offerOf(await h.commands.run(rotate, expired));
    h.state.sent.length = 0;
    return { h, offer, expired };
  }

  it("sends the receipt's compare-and-swap pair, once", async () => {
    const { h, offer } = await armed();
    h.reply({ binding: binding("lead:s2", "s2-thread", 4) });
    expect(await h.commands.undo(offer)).toMatchObject({ status: "done" });
    expect(h.state.sent).toMatchObject([
      { type: "lead.bind", expectedGeneration: 3, expectedThread: ref("next-thread") },
    ]);
    // Spent: a second press does nothing.
    expect(await h.commands.undo(offer)).toEqual({ status: "blocked", block: "expired" });
    expect(h.state.sent).toHaveLength(1);
  });

  it.each([
    ["the permission", { permitted: false }, "forbidden"],
    ["the capability", { supported: false }, "unsupported"],
    ["the connection", { connected: false }, "offline"],
  ] as const)(
    "is refused when %s is gone by the time it is used",
    async (_what, lacking, block) => {
      const { h, offer } = await armed();
      // Nothing told the engine: it has to read access again itself.
      h.state.access = { ...FULL_ACCESS, ...lacking };
      expect(await h.commands.undo(offer)).toEqual({ status: "blocked", block });
      expect(h.state.sent).toEqual([]);
      h.state.access = FULL_ACCESS;
      expect(await h.commands.undo(offer)).toEqual({ status: "blocked", block: "expired" });
    },
  );

  it("is refused past a mode ceiling set since the change", async () => {
    const { h, offer } = await armed();
    h.state.access = { ...FULL_ACCESS, maxRuntimeMode: "auto" };
    expect(await h.commands.undo(offer)).toEqual({ status: "blocked", block: "caller-ceiling" });
    expect(h.state.sent).toEqual([]);
  });

  it.each([
    [
      "a disconnect",
      (h: Harness): void => void (h.state.access = { ...FULL_ACCESS, connected: false }),
    ],
    [
      "a lost permission",
      (h: Harness): void => void (h.state.access = { ...FULL_ACCESS, permitted: false }),
    ],
    ["a new session", (h: Harness): void => void (h.state.session = {})],
    [
      "a newer binding in the snapshot",
      (h: Harness): void =>
        void (h.state.snapshot = { bindings: [binding("lead:s2", "elsewhere", 4)], edges: [] }),
    ],
    [
      "the binding retired in the snapshot",
      (h: Harness): void =>
        void (h.state.snapshot = {
          bindings: [{ ...rotated.binding, state: "retired" }],
          edges: [],
        }),
    ],
  ] as const)("expires on %s and never comes back", async (_what, lose) => {
    const { h, offer, expired } = await armed();
    h.change(() => lose(h));
    expect(expired).toHaveBeenCalledTimes(1);
    expect(h.commands.isArmed(offer)).toBe(false);
    expect(h.state.watchers.size).toBe(0);
    // The old state returns; the Undo does not.
    h.change(() => {
      h.state.access = FULL_ACCESS;
      h.state.snapshot = { bindings: [S2], edges: [] };
    });
    expect(await h.commands.undo(offer)).toEqual({ status: "blocked", block: "expired" });
    expect(h.state.sent).toEqual([]);
  });

  it("runs out after a fixed time, also when nothing else changed", async () => {
    const { h, offer, expired } = await armed();
    const [timer] = h.state.timers;
    expect(timer?.ms).toBe(LEAD_SUPERVISION_UNDO_MS);
    timer!.run();
    expect(expired).toHaveBeenCalledTimes(1);
    expect(await h.commands.undo(offer)).toEqual({ status: "blocked", block: "expired" });
    expect(h.state.sent).toEqual([]);

    // An Undo that ends another way leaves no timer behind.
    const used = await armed();
    used.h.commands.dismiss(used.offer);
    expect(used.h.state.timers.size).toBe(0);
  });

  it("will not retire a new lead that has been given workers since", async () => {
    const bound = binding("lead:id-1", "thread-1");
    const bind: LeadSupervisionRequest = {
      action: "bind",
      environmentId: ENV,
      role: "lead",
      target: target("thread-1"),
      restore: null,
    };
    const start = async () => {
      const h = harness();
      h.reply({ binding: bound, previousBinding: null });
      const expired = vi.fn();
      const offer = offerOf(await h.commands.run(bind, expired));
      h.state.sent.length = 0;
      return { h, offer, expired };
    };
    // Another client attached a worker: the generation is the same, the retire would detach it.
    const adopted = { bindings: [bound], edges: [edge(worker("w1"), bound.lead, 1)] };

    const watched = await start();
    watched.h.change(() => void (watched.h.state.snapshot = { bindings: [bound], edges: [] }));
    expect(watched.h.commands.isArmed(watched.offer)).toBe(true);
    watched.h.change(() => void (watched.h.state.snapshot = adopted));
    expect(watched.expired).toHaveBeenCalledTimes(1);

    // Nothing announced the worker; Undo reads the snapshot itself before it sends.
    const unwatched = await start();
    unwatched.h.state.snapshot = adopted;
    expect(await unwatched.h.commands.undo(unwatched.offer)).toEqual({
      status: "blocked",
      block: "stale",
    });
    expect(unwatched.h.state.sent).toEqual([]);
  });

  it("holds while the snapshot catches up to the receipt", async () => {
    const { h, offer, expired } = await armed();
    h.change(() => void (h.state.snapshot = { bindings: [rotated.binding], edges: [] }));
    expect(expired).not.toHaveBeenCalled();
    expect(h.commands.isArmed(offer)).toBe(true);
  });

  it("expires when the snapshot shows the edge it would reverse at a later revision", async () => {
    const h = harness({ bindings: [S2] });
    h.reply({ edge: edge(worker("w1"), S2.lead, 1), previousEdge: null });
    const done = await h.commands.run({
      action: "reparent",
      environmentId: ENV,
      child: worker("w1"),
      from: { parent: null, revision: NonNegativeInt.make(0) },
      parent: S2.lead,
    });
    const offer = offerOf(done);
    h.change(
      () => void (h.state.snapshot = { bindings: [S2], edges: [edge(worker("w1"), S2.lead, 1)] }),
    );
    expect(h.commands.isArmed(offer)).toBe(true);
    h.change(
      () => void (h.state.snapshot = { bindings: [S2], edges: [edge(worker("w1"), PM.lead, 2)] }),
    );
    expect(h.commands.isArmed(offer)).toBe(false);
  });

  it("is dropped by a dismissal and by the next request", async () => {
    const first = await armed();
    first.h.commands.dismiss(first.offer);
    expect(first.expired).not.toHaveBeenCalled();
    expect(await first.h.commands.undo(first.offer)).toEqual({
      status: "blocked",
      block: "expired",
    });

    const second = await armed();
    second.h.refuse("cycle");
    await second.h.commands.run(retire);
    expect(second.expired).toHaveBeenCalledTimes(1);
    expect(second.h.commands.isArmed(second.offer)).toBe(false);
  });

  it("on a stale conflict reads the records again, stays spent, and never retries", async () => {
    const { h, offer } = await armed();
    h.refuse("stale_binding");
    expect(await h.commands.undo(offer)).toMatchObject({
      status: "failed",
      reason: "stale_binding",
      partial: false,
    });
    expect(h.state.sent).toHaveLength(1);
    expect(h.state.refreshed).toBe(1);
    // A reply that would now succeed is never asked for.
    h.reply({ binding: binding("lead:s2", "s2-thread", 4) });
    expect(await h.commands.undo(offer)).toEqual({ status: "blocked", block: "expired" });
    expect(h.state.sent).toHaveLength(1);
  });

  it("stops a retire's Undo at the first child the server refuses", async () => {
    const h = harness({ bindings: [S2] });
    h.reply({
      binding: { ...S2, state: "retired", retiredAt: NOW },
      previousBinding: S2,
      detachedChildren: [edge(worker("w1"), null, 7), edge(worker("w2"), null, 3)],
    });
    const done = await h.commands.run(retire);
    h.state.sent.length = 0;
    h.reply({ binding: binding("lead:s2", "s2-thread", 3) });
    h.refuse("stale_edge");
    expect(await h.commands.undo(offerOf(done))).toMatchObject({
      status: "failed",
      reason: "stale_edge",
      partial: true,
    });
    // The bind and the first child went out; the second child was never tried.
    expect(h.state.sent.map((command) => command.type)).toEqual([
      "lead.bind",
      "supervision.reparent",
    ]);
    expect(h.state.refreshed).toBe(1);
  });

  it("stops a retire's Undo partway when the session changes between its steps", async () => {
    const h = harness({ bindings: [S2] });
    h.reply({
      binding: { ...S2, state: "retired", retiredAt: NOW },
      previousBinding: S2,
      detachedChildren: [edge(worker("w1"), null, 7)],
    });
    const done = await h.commands.run(retire);
    h.state.sent.length = 0;
    h.reply({ binding: binding("lead:s2", "s2-thread", 3) });
    // The snapshot stream starts over while the bind is on its way.
    h.state.onSend = () => void (h.state.session = {});
    expect(await h.commands.undo(offerOf(done))).toMatchObject({ status: "failed", partial: true });
    expect(h.state.sent.map((command) => command.type)).toEqual(["lead.bind"]);
  });
});

describe("the supervision menu", () => {
  const ids = (h: Harness, threadId: string) => h.menu(threadId).map((item) => item.id);

  it("offers each thread the changes its place in the graph allows", () => {
    const h = harness({
      bindings: [PM, S2],
      edges: [edge({ kind: "lead", lead: S2.lead }, PM.lead, 1), edge(worker("w1"), S2.lead, 4)],
    });
    expect(ids(h, "plain")).toEqual([
      "lead:bind:lead",
      "lead:bind:pm",
      "lead:takeover",
      "lead:adopt",
    ]);
    expect(ids(h, "w1")).toEqual(["lead:adopt", "lead:detach"]);
    expect(ids(h, "s2-thread")).toEqual(["lead:rotate-fresh", "lead:detach", "lead:retire"]);
    expect(ids(h, "pm-thread")).toEqual(["lead:rotate-fresh", "lead:retire"]);
    // A worker can move to the PM, and leaves with the revision it was shown at.
    const move = h.menu("w1")[0]!.children!;
    expect(move.map((item) => item.label)).toEqual(["pm-thread"]);
    expect(move[0]!.request).toMatchObject({
      from: { parent: S2.lead, revision: 4 },
      parent: PM.lead,
    });
    expect(findLeadSupervisionMenuItem(h.menu("w1"), move[0]!.id)).toEqual(move[0]);
  });

  it("binds a thread again as the lead it was last", () => {
    const was = (leadId: string, retiredAt: string) =>
      binding(leadId, "plain", 1, { state: "retired", retiredAt: IsoDateTime.make(retiredAt) });
    const first = was("lead:first", "2026-12-01T00:00:00.000Z");
    const last = was("lead:last", "2026-12-02T00:00:00.000Z");
    const h = harness({ bindings: [first, last] });
    expect(h.menu("plain")[0]).toMatchObject({
      id: "lead:bind:lead",
      request: { restore: { lead: last.lead } },
    });
  });

  it("neither moves nor retires the system orchestrator", () => {
    const system = binding(SYSTEM_ORCHESTRATOR_LEAD_ID, "system-thread");
    const h = harness({
      bindings: [system, PM],
      edges: [edge({ kind: "lead", lead: system.lead }, PM.lead, 1)],
    });
    // Project dispatch would be left without a lead: nothing binds it again.
    expect(ids(h, "system-thread")).toEqual(["lead:detach"]);
    expect(ids(h, "pm-thread")).toContain("lead:retire");
  });

  it("offers only leads that run here and that the user can see", () => {
    const elsewhere = EnvironmentId.make("env-b");
    // A lead of this environment whose thread runs on another machine.
    const mirrored = binding("lead:mirrored", "far-thread", 1, {
      target: {
        environmentId: elsewhere,
        threadId: ThreadId.make("far-thread"),
        projectId: PROJECT,
      },
    });
    const h = harness({ bindings: [S2, mirrored] });
    const picks = (id: string) =>
      h
        .menu("plain")
        .find((item) => item.id === id)
        ?.children?.map((item) => item.label);
    expect(picks("lead:adopt")).toEqual(["s2-thread"]);
    expect(picks("lead:takeover")).toEqual(["s2-thread"]);
    // A tag filter hides the lead's thread.
    h.state.hidden.add(threadKey(ref("s2-thread")));
    expect(ids(h, "plain")).toEqual(["lead:bind:lead", "lead:bind:pm"]);
  });

  it("is empty without the capability, and disabled without permission or a connection", () => {
    const h = harness({ bindings: [S2] });
    h.state.access = { ...FULL_ACCESS, supported: false };
    expect(h.menu("s2-thread")).toEqual([]);
    for (const lacking of [{ permitted: false }, { connected: false }]) {
      h.state.access = { ...FULL_ACCESS, ...lacking };
      const items = h.menu("s2-thread");
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((item) => item.disabled && item.detail !== undefined)).toBe(true);
    }
  });

  it("disables the entries a mode ceiling blocks", () => {
    const h = harness({ bindings: [S2] });
    h.state.modes.set("s2-thread", { runtimeMode: "auto" });
    const adopt = h.menu("plain").find((item) => item.id === "lead:adopt")!;
    expect(adopt).toMatchObject({ disabled: true });
    expect(adopt.children![0]).toMatchObject({ disabled: true });
    expect(h.menu("plain")[0]).toMatchObject({ id: "lead:bind:lead", disabled: false });
  });

  it("offers a lead's worker list Supervise on its own subagents and Detach on its workers", () => {
    const h = harness({ bindings: [S2], edges: [edge(worker("w1"), S2.lead, 4)] });
    const action = (row: Parameters<typeof deriveLeadWorkerRowAction>[0]["row"]) =>
      deriveLeadWorkerRowAction({
        lead: S2,
        row,
        snapshot: h.state.snapshot,
        access: h.state.access,
        threads: h.threads,
      });
    const row = { parentLead: null, leadBinding: null };
    expect(action({ ...row, ref: ref("sub"), ownership: "native" })?.request).toMatchObject({
      child: worker("sub"),
      from: { parent: null, revision: 0 },
      parent: S2.lead,
    });
    expect(
      action({ ...row, ref: ref("w1"), parentLead: S2.lead, ownership: "adopted" })?.request,
    ).toMatchObject({ from: { parent: S2.lead, revision: 4 }, parent: null });
    // A worker of a lead further down is that lead's to detach.
    expect(
      action({ ...row, ref: ref("w1"), parentLead: PM.lead, ownership: "adopted" }),
    ).toBeNull();
  });

  it("reads a subagent's own binding and edge, which its row does not carry", () => {
    const sub = binding("lead:sub", "sub-lead");
    const manager = binding("lead:manager", "sub-pm", 1, { role: "pm" });
    const h = harness({
      bindings: [PM, S2, sub, manager],
      edges: [
        edge({ kind: "lead", lead: S2.lead }, PM.lead, 1),
        edge(worker("sub-worker"), S2.lead, 6),
        edge(worker("sub-other"), PM.lead, 2),
      ],
    });
    const input = { snapshot: h.state.snapshot, access: h.state.access, threads: h.threads };
    const native = (threadId: string, lead = S2) =>
      deriveLeadWorkerRowAction({
        ...input,
        lead,
        row: { ref: ref(threadId), parentLead: null, leadBinding: null, ownership: "native" },
      });
    // Supervised by the viewed lead: it can be let go again.
    expect(native("sub-worker")).toMatchObject({
      id: "lead:row:detach",
      request: {
        child: worker("sub-worker"),
        from: { parent: S2.lead, revision: 6 },
        parent: null,
      },
    });
    // Supervised by another lead: not this lead's to move.
    expect(native("sub-other")).toBeNull();
    // A subagent that became a lead is adopted as a lead, never as a worker.
    expect(native("sub-lead")).toMatchObject({
      id: "lead:row:adopt",
      request: { child: { kind: "lead", lead: sub.lead }, parent: S2.lead },
    });
    // No project manager under a lead, and no lead under one it supervises.
    expect(native("sub-pm")).toBeNull();
    expect(native("pm-thread")).toBeNull();
    expect(native("s2-thread", PM)).toMatchObject({ id: "lead:row:detach" });

    // Lists without a control per subagent ask which one instead.
    const menus = deriveLeadSubagentMenus({
      ...input,
      lead: S2,
      subagents: ["sub-worker", "sub-other", "sub-lead", "plain"].map((threadId) => ({
        ref: ref(threadId),
        title: threadId,
      })),
    });
    expect(
      menus.map((menu) => [menu.id, menu.children?.map((entry) => entry.label)] as const),
    ).toEqual([
      ["lead:row:adopt", ["sub-lead", "plain"]],
      ["lead:row:detach", ["sub-worker"]],
    ]);
  });
});

describe("carrying a menu entry through", () => {
  function surface() {
    const notices: Array<LeadSupervisionNotice & { down: boolean }> = [];
    let shownNext = () => {};
    return {
      notices,
      /** Settles when the next notice is shown. */
      next: () => new Promise<void>((resolve) => void (shownNext = resolve)),
      picks: [] as Array<number>,
      resolve: (message: unknown) => String(message),
      choose: async function (this: { picks: Array<number> }) {
        return this.picks.shift() ?? -1;
      },
      notify: (notice: LeadSupervisionNotice) => {
        const shown = { ...notice, down: false };
        notices.push(shown);
        shownNext();
        return () => void (shown.down = true);
      },
    };
  }

  it("asks which lead, then shows a notice whose Undo comes down when it expires", async () => {
    const h = harness({ bindings: [S2] });
    const ui = surface();
    const adopt = h.menu("plain").find((item) => item.id === "lead:adopt")!;
    // Backing out of the choice sends nothing.
    expect(await performLeadSupervisionMenuItem(h.commands, adopt, ui as never)).toBeNull();
    expect(h.state.sent).toEqual([]);

    ui.picks.push(0);
    h.reply({ edge: edge(worker("plain"), S2.lead, 1), previousEdge: null });
    await performLeadSupervisionMenuItem(h.commands, adopt, ui as never);
    expect(ui.notices).toHaveLength(1);
    expect(ui.notices[0]).toMatchObject({ tone: "success", down: false });
    expect(ui.notices[0]!.undo).toBeTypeOf("function");
    h.change(() => void (h.state.access = { ...FULL_ACCESS, connected: false }));
    expect(ui.notices[0]!.down).toBe(true);

    // Pressing Undo takes its notice down at once and reports how the reversal went.
    h.state.access = FULL_ACCESS;
    ui.picks.push(0);
    h.reply({ edge: edge(worker("plain"), S2.lead, 1), previousEdge: null });
    await performLeadSupervisionMenuItem(h.commands, adopt, ui as never);
    h.reply({ edge: edge(worker("plain"), null, 2) });
    const offered = ui.notices.at(-1)!;
    const reported = ui.next();
    offered.undo!();
    expect(offered.down).toBe(true);
    await reported;
    expect(ui.notices.at(-1)).toMatchObject({ tone: "success" });
    expect(h.state.sent.at(-1)).toMatchObject({ expectedParent: S2.lead, expectedRevision: 1 });
  });

  it("drops the Undo when its notice closes, and reports a refusal", async () => {
    const h = harness({ bindings: [S2] });
    const ui = surface();
    const retireItem = h.menu("s2-thread").find((item) => item.id === "lead:retire")!;
    h.reply({ binding: { ...S2, state: "retired" }, previousBinding: S2 });
    const outcome = await performLeadSupervisionMenuItem(h.commands, retireItem, ui as never);
    ui.notices[0]!.onClose!();
    expect(h.commands.isArmed(offerOf(outcome))).toBe(false);

    h.refuse("stale_binding");
    await performLeadSupervisionMenuItem(h.commands, retireItem, ui as never);
    expect(ui.notices.at(-1)).toMatchObject({ tone: "error" });
    expect(ui.notices.at(-1)!.undo).toBeUndefined();
  });
});

describe("controls wired to atoms", () => {
  function wired() {
    const registry = AtomRegistry.make();
    const phase = Atom.make<EnvironmentConnectionPhase>("connected");
    const permitted = Atom.make(true);
    const config = Atom.make<{ leadSupervision: boolean; maxRuntimeMode?: RuntimeMode }>({
      leadSupervision: true,
      maxRuntimeMode: "auto",
    });
    const state = Atom.make({
      snapshot: { bindings: [S2], edges: [] } as LeadSupervisionSnapshot,
      freshness: "current" as const,
      supported: true,
      live: true,
    });
    const shells = new Map<string, EnvironmentThreadShell>();
    const orchestrated: Array<OrchestrationV2Command> = [];
    const server = { refuses: false };
    const configValue = Atom.make((get) => ({
      environment: { capabilities: { leadSupervision: get(config).leadSupervision } },
      managedPolicy: { limits: { maxRuntimeMode: get(config).maxRuntimeMode } },
    }));
    const controls = createLeadSupervisionControls({
      registry,
      configValueAtom: () => configValue as never,
      connectionPhaseAtom: () => phase,
      environmentStateAtom: () => state,
      subscriptionAtom: () => Atom.make(null),
      dispatchCommand: {
        label: "dispatch",
        run: () =>
          server.refuses
            ? Effect.fail({ _tag: "LeadSupervisionError", reason: "target_unavailable" })
            : Effect.succeed(receipt(rotated)),
        permissionAtom: () => permitted,
      },
      orchestrationCommand: {
        label: "orchestrate",
        run: (_registry, { input }) => Effect.sync(() => void orchestrated.push(input)),
      },
      threadShell: (at) => shells.get(at.threadId) ?? null,
      hiddenThreadKeysAtom: Atom.make<ReadonlySet<string>>(new Set<string>()),
      uuid: () => "id",
      creationSource: "web",
    });
    return { registry, phase, permitted, config, controls, shells, orchestrated, server };
  }

  it("gates on the capability, the permission and the real connection", () => {
    const { registry, phase, permitted, config, controls } = wired();
    const access = controls.accessAtom(ENV);
    expect(registry.get(access)).toEqual({ ...FULL_ACCESS, maxRuntimeMode: "auto" });
    registry.set(phase, "reconnecting");
    registry.set(permitted, false);
    registry.set(config, { leadSupervision: false });
    expect(registry.get(access)).toEqual({
      supported: false,
      permitted: false,
      connected: false,
      maxRuntimeMode: undefined,
    });
  });

  it.each([
    [
      "the connection drops",
      (w: ReturnType<typeof wired>) => w.registry.set(w.phase, "reconnecting"),
    ],
    [
      "the permission is withdrawn",
      (w: ReturnType<typeof wired>) => w.registry.set(w.permitted, false),
    ],
    [
      "the snapshot stream starts a new attempt",
      (w: ReturnType<typeof wired>) => w.registry.set(supervisionAttemptAtom(ENV), {}),
    ],
  ] as const)("expires an Undo the moment %s", async (_what, lose) => {
    const w = wired();
    const offer = offerOf(await w.controls.run(rotate));
    expect(w.controls.isArmed(offer)).toBe(true);
    lose(w);
    expect(w.controls.isArmed(offer)).toBe(false);
  });

  it("says a thread with no entries is unavailable, not that the environment lacks support", async () => {
    const w = wired();
    const notify = vi.fn(() => () => {});
    const surface = { resolve: String, choose: vi.fn(), notify } as never;
    // No shell, as for a thread that is gone: its menu is empty.
    expect(await w.controls.open(ref("gone"), surface)).toBeNull();
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description: "That thread is not available for lead supervision.",
      }),
    );
    w.registry.set(w.config, { leadSupervision: false });
    await w.controls.open(ref("gone"), surface);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description: "This environment does not support lead supervision.",
      }),
    );
  });

  it("gives the thread made for a rotation its lead's tools, and never deletes it", async () => {
    const w = wired();
    const toolOverrides = { mcpServers: { github: false } };
    w.shells.set("s2-thread", {
      title: "Lead",
      projectId: PROJECT,
      runtimeMode: "auto",
      interactionMode: "default",
      archivedAt: null,
      deletedAt: null,
      handoff: null,
      lineage: {},
      source: {
        projectId: PROJECT,
        title: "Lead",
        modelSelection: { provider: "codex", model: "gpt-5" },
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        toolOverrides,
      },
    } as never);
    // Refused, undone or done: another client may have a lead or a side chat on it by then.
    w.server.refuses = true;
    expect(await w.controls.run({ ...rotate, target: null })).toMatchObject({ status: "failed" });
    w.server.refuses = false;
    await w.controls.undo(offerOf(await w.controls.run({ ...rotate, target: null })));
    expect(w.orchestrated.map((command) => command.type)).toEqual([
      "thread.create",
      "thread.create",
    ]);
    expect(w.orchestrated[0]).toMatchObject({ toolOverrides });
  });
});
