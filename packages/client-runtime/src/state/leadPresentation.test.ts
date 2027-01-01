import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  LeadId,
  type LeadBinding,
  type LeadSupervisionSnapshot,
  type SupervisionEdge,
} from "@t3tools/contracts/leadSupervision";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { type EnvironmentCatalogState } from "./connections.ts";
import { threadKey } from "./entities.ts";
import {
  createLeadSupervisionAtoms,
  EMPTY_LEAD_SUPERVISION_SNAPSHOT,
  filterAuthoritativeLeadSnapshot,
  findActiveBindingByLeadRef,
  findActiveLeadBindingForThread,
  findSupervisorEdgeForThread,
  verifiedLeadMirrors,
  type LeadMirrorLinks,
} from "./leadSupervision.ts";
import {
  classifyLeadWorkerHealth,
  createLeadPendingRequestAtoms,
  deriveLeadBreadcrumbs,
  deriveLeadRowSubtitle,
  deriveLeadStatus,
  deriveLeadWorkersProjection,
  extractThreadPendingCards,
  LEAD_WORKER_HEALTH_GROUPS,
  leadBreadcrumbFreshnessLabel,
  leadBreadcrumbOpenRef,
  leadBreadcrumbTitle,
  leadWorkerRowDetails,
  leadWorkerStatusLabel,
  orderStickyPendingCards,
  pendingCardHostEnvironmentId,
  reconcileStickyPendingCards,
  scopedPendingCardKey,
  selectLeadConversation,
  type ScopedLeadPendingCard,
} from "./leadPresentation.ts";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
  type ThreadStructureVisibleTurnItem,
} from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import { partitionThreadList } from "./threadList.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

const ENV_A = EnvironmentId.make("env-shuvdev");
const ENV_B = EnvironmentId.make("env-shuvbot");
const PROJ_A = ProjectId.make("proj-a");
const PROJ_B = ProjectId.make("proj-b");
const PM_THREAD = ThreadId.make("thread-pm");
const LEAD_THREAD_G1 = ThreadId.make("thread-lead-g1");
const LEAD_THREAD_G2 = ThreadId.make("thread-lead-g2");
const WORKER_1 = ThreadId.make("thread-worker-1");
const WORKER_2 = ThreadId.make("thread-worker-2");
const WORKER_3 = ThreadId.make("thread-worker-3");
const WORKER_4 = ThreadId.make("thread-worker-4");

function makeShell(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  connectionPhase: EnvironmentConnectionPhase = "connected",
): EnvironmentThreadShell {
  return {
    ...presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: threadId,
      projectId: environmentId === ENV_A ? PROJ_A : PROJ_B,
      title: `Title ${threadId}`,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      ...overrides,
    }),
    connectionPhase,
  };
}

function makeBinding(input: {
  homeEnvironmentId: EnvironmentId;
  leadId: string;
  role: "pm" | "lead";
  targetEnvironmentId: EnvironmentId;
  targetProjectId: ProjectId;
  targetThreadId: ThreadId;
  generation?: number;
  state?: "active" | "retired";
  boundAt?: string;
}): LeadBinding {
  return {
    lead: {
      homeEnvironmentId: input.homeEnvironmentId,
      leadId: LeadId.make(input.leadId),
    },
    role: input.role,
    target: {
      environmentId: input.targetEnvironmentId,
      projectId: input.targetProjectId,
      threadId: input.targetThreadId,
    },
    generation: PositiveInt.make(input.generation ?? 1),
    state: input.state ?? "active",
    boundAt: IsoDateTime.make(input.boundAt ?? "2026-12-30T10:00:00.000Z"),
  };
}

function makeRow(
  item: ThreadStructureVisibleTurnItem["item"],
  position: number,
  visibility: ThreadStructureVisibleTurnItem["visibility"] = "local",
): ThreadStructureVisibleTurnItem {
  return {
    position,
    visibility,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
}

describe("leadSupervision capability gating", () => {
  it("falls back gracefully without opening RPC when leadSupervision capability is absent", () => {
    let subscribed = 0;
    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [
          ENV_A,
          {
            target: {
              _tag: "PrimaryConnectionTarget",
              environmentId: ENV_A,
              label: "Primary",
              url: "http://127.0.0.1:3773",
            },
            enabled: true,
          },
        ],
      ]),
    } as unknown as EnvironmentCatalogState);
    const atoms = createLeadSupervisionAtoms({
      catalogValueAtom: catalogAtom,
      configValueAtom: () =>
        Atom.make<
          Parameters<typeof createLeadSupervisionAtoms>[0]["configValueAtom"] extends (
            id: EnvironmentId,
          ) => Atom.Atom<infer T>
            ? T
            : never
        >({
          environment: { capabilities: {} },
        } as unknown as Parameters<
          typeof createLeadSupervisionAtoms
        >[0]["configValueAtom"] extends (id: EnvironmentId) => Atom.Atom<infer T>
          ? T
          : never),
      connectionPhaseAtom: () => Atom.make<EnvironmentConnectionPhase>("connected"),
      subscriptionAtom: () => {
        subscribed += 1;
        return Atom.make(AsyncResult.success(EMPTY_LEAD_SUPERVISION_SNAPSHOT));
      },
    });
    const registry = AtomRegistry.make();
    const state = registry.get(atoms.environmentStateAtom(ENV_A));
    expect(state.supported).toBe(false);
    expect(state.freshness).toBe("unavailable");
    expect(state.snapshot).toEqual(EMPTY_LEAD_SUPERVISION_SNAPSHOT);
    expect(subscribed).toBe(0);
  });

  it("validates snapshot origin ownership, supersedes older generations, and clears snapshot on authoritative capability removal", () => {
    const validBinding = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-local",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: LEAD_THREAD_G1,
      generation: 1,
    });
    const forgedRemoteBinding = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-forged",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: WORKER_1,
      generation: 1,
    });
    // Homed here and pointing at another environment's thread: a mirror, kept, and never a
    // claim that the remote thread is a lead.
    const mirrorBinding = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-cross",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: WORKER_2,
      generation: 1,
    });
    const filtered = filterAuthoritativeLeadSnapshot(ENV_A, {
      bindings: [validBinding, forgedRemoteBinding, mirrorBinding],
      edges: [
        {
          child: { kind: "worker", environmentId: ENV_A, projectId: PROJ_A, threadId: WORKER_1 },
          parent: validBinding.lead,
          revision: NonNegativeInt.make(1),
          ownership: "spawned",
          changedAt: IsoDateTime.make("2026-12-30T10:00:00.000Z"),
        },
        {
          child: { kind: "worker", environmentId: ENV_B, projectId: PROJ_B, threadId: WORKER_2 },
          parent: validBinding.lead,
          revision: NonNegativeInt.make(1),
          ownership: "adopted",
          changedAt: IsoDateTime.make("2026-12-30T10:00:00.000Z"),
        },
      ],
    });
    expect(filtered.bindings).toEqual([validBinding, mirrorBinding]);
    expect(
      findActiveLeadBindingForThread(filtered, { environmentId: ENV_B, threadId: WORKER_2 }),
    ).toBeNull();
    expect(filtered.edges).toHaveLength(1);
    expect(filtered.edges[0]?.child).toMatchObject({ environmentId: ENV_A, threadId: WORKER_1 });

    // A scoped key joins its parts with a NUL, so an id holding one could be read back as another
    // machine's thread. Such a target or worker never gets past the boundary.
    const withTarget = (target: Partial<LeadBinding["target"]>): LeadBinding => ({
      ...mirrorBinding,
      target: { ...mirrorBinding.target, ...target },
    });
    expect(
      filterAuthoritativeLeadSnapshot(ENV_A, {
        bindings: [
          validBinding,
          withTarget({ environmentId: EnvironmentId.make(`${ENV_B}\u0000${WORKER_1}`) }),
          withTarget({ projectId: ProjectId.make(`${PROJ_B}\u0000x`) }),
          withTarget({ threadId: ThreadId.make(`x\u0000${WORKER_2}`) }),
        ],
        edges: [
          {
            ...filtered.edges[0]!,
            child: {
              kind: "worker",
              environmentId: ENV_A,
              projectId: PROJ_A,
              threadId: ThreadId.make(`${WORKER_1}\u0000x`),
            },
          },
        ],
      }),
    ).toEqual({ bindings: [validBinding], edges: [] });

    // Higher-generation retired binding supersedes lower-generation active binding.
    const supersededSnapshot: LeadSupervisionSnapshot = {
      bindings: [
        validBinding,
        makeBinding({
          homeEnvironmentId: ENV_A,
          leadId: "lead-local",
          role: "lead",
          targetEnvironmentId: ENV_A,
          targetProjectId: PROJ_A,
          targetThreadId: LEAD_THREAD_G1,
          generation: 2,
          state: "retired",
        }),
      ],
      edges: [],
    };
    expect(
      findActiveLeadBindingForThread(supersededSnapshot, {
        environmentId: ENV_A,
        threadId: LEAD_THREAD_G1,
      }),
    ).toBeNull();
    expect(findActiveBindingByLeadRef(supersededSnapshot, validBinding.lead)).toBeNull();

    // Authoritative capability removal clears cached snapshot while transient null config retains stale data.
    type ConfigArg = Parameters<typeof createLeadSupervisionAtoms>[0]["configValueAtom"] extends (
      id: EnvironmentId,
    ) => Atom.Atom<infer T>
      ? T
      : never;
    const configAtom = Atom.make<ConfigArg>({
      environment: { capabilities: { leadSupervision: true } },
    } as unknown as ConfigArg);
    const phaseAtom = Atom.make<EnvironmentConnectionPhase>("connected");
    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [
          ENV_A,
          {
            target: {
              _tag: "PrimaryConnectionTarget",
              environmentId: ENV_A,
              label: "Primary",
              url: "http://127.0.0.1:3773",
            },
            enabled: true,
          },
        ],
      ]),
    } as unknown as EnvironmentCatalogState);
    const atoms = createLeadSupervisionAtoms({
      catalogValueAtom: catalogAtom,
      configValueAtom: () => configAtom,
      connectionPhaseAtom: () => phaseAtom,
      subscriptionAtom: () =>
        Atom.make(AsyncResult.success({ bindings: [validBinding], edges: [] })),
    });
    const registry = AtomRegistry.make();
    expect(registry.get(atoms.environmentStateAtom(ENV_A)).snapshot.bindings).toHaveLength(1);

    // Transient disconnect (config === null) keeps stale snapshot.
    registry.set(configAtom, null);
    registry.set(phaseAtom, "reconnecting");
    const transient = registry.get(atoms.environmentStateAtom(ENV_A));
    expect(transient.freshness).toBe("stale");
    expect(transient.snapshot.bindings).toHaveLength(1);

    // Authoritative config without leadSupervision clears cached snapshot.
    registry.set(configAtom, { environment: { capabilities: {} } } as unknown as ConfigArg);
    registry.set(phaseAtom, "connected");
    const removed = registry.get(atoms.environmentStateAtom(ENV_A));
    expect(removed.supported).toBe(false);
    expect(removed.freshness).toBe("unavailable");
    expect(removed.snapshot).toEqual(EMPTY_LEAD_SUPERVISION_SNAPSHOT);
  });
});

describe("deriveLeadWorkersProjection", () => {
  it("groups workers into the 6 health states, preserves nested PM -> Lead -> Worker trees, and ranks by most actionable descendant", () => {
    const pmBinding = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "pm-main",
      role: "pm",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: PM_THREAD,
    });
    const subLeadBinding = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-sub",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: LEAD_THREAD_G1,
    });

    const edges: SupervisionEdge[] = [
      {
        child: { kind: "lead", lead: subLeadBinding.lead },
        parent: pmBinding.lead,
        revision: NonNegativeInt.make(1),
        ownership: "adopted",
        changedAt: IsoDateTime.make("2026-12-30T10:01:00.000Z"),
      },
      {
        child: {
          kind: "worker",
          environmentId: ENV_B,
          projectId: PROJ_B,
          threadId: WORKER_1,
        },
        parent: subLeadBinding.lead,
        revision: NonNegativeInt.make(1),
        ownership: "spawned",
        changedAt: IsoDateTime.make("2026-12-30T10:02:00.000Z"),
      },
      {
        child: {
          kind: "worker",
          environmentId: ENV_A,
          projectId: PROJ_A,
          threadId: WORKER_2,
        },
        parent: pmBinding.lead,
        revision: NonNegativeInt.make(1),
        ownership: "spawned",
        changedAt: IsoDateTime.make("2026-12-30T10:03:00.000Z"),
      },
      {
        child: {
          kind: "worker",
          environmentId: ENV_A,
          projectId: PROJ_A,
          threadId: WORKER_3,
        },
        parent: pmBinding.lead,
        revision: NonNegativeInt.make(1),
        ownership: "adopted",
        changedAt: IsoDateTime.make("2026-12-30T10:04:00.000Z"),
      },
      {
        child: {
          kind: "worker",
          environmentId: ENV_A,
          projectId: PROJ_A,
          threadId: WORKER_4,
        },
        parent: pmBinding.lead,
        revision: NonNegativeInt.make(1),
        ownership: "spawned",
        changedAt: IsoDateTime.make("2026-12-30T10:05:00.000Z"),
      },
    ];

    const snapshot: LeadSupervisionSnapshot = {
      bindings: [pmBinding, subLeadBinding],
      edges,
    };

    const subLeadShell = makeShell(ENV_B, LEAD_THREAD_G1, { status: "completed" });
    const worker1Shell = makeShell(ENV_B, WORKER_1, {
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-worker-1"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe("2026-12-30T10:02:30.000Z"),
      },
    });
    const worker2Shell = makeShell(ENV_A, WORKER_2, {
      status: "running",
      activityRunStatus: "running",
    });
    const worker3Shell = makeShell(ENV_A, WORKER_3, { status: "failed" });
    const worker4Shell = makeShell(ENV_A, WORKER_4, { status: "cancelled" });

    const shellsByKey = new Map<string, EnvironmentThreadShell>([
      [threadKey({ environmentId: ENV_B, threadId: LEAD_THREAD_G1 }), subLeadShell],
      [threadKey({ environmentId: ENV_B, threadId: WORKER_1 }), worker1Shell],
      [threadKey({ environmentId: ENV_A, threadId: WORKER_2 }), worker2Shell],
      [threadKey({ environmentId: ENV_A, threadId: WORKER_3 }), worker3Shell],
      [threadKey({ environmentId: ENV_A, threadId: WORKER_4 }), worker4Shell],
    ]);

    const projection = deriveLeadWorkersProjection({
      currentRef: { environmentId: ENV_A, threadId: PM_THREAD },
      snapshot,
      shellsByKey,
      freshnessByEnvironment: new Map([
        [ENV_A, "current"],
        [ENV_B, "current"],
      ]),
    });

    expect(LEAD_WORKER_HEALTH_GROUPS).toEqual([
      "needs-user",
      "working",
      "waiting",
      "failed",
      "done",
      "stopped",
    ]);

    // The `done` sub-lead lifts into `needs-user` because its child `WORKER_1` needs input.
    const needsUserGroup = projection.groups.find((g) => g.health === "needs-user");
    expect(
      needsUserGroup?.rows.map((r) => [r.ref?.threadId, r.depth, r.health, r.treeHealth]),
    ).toEqual([
      [LEAD_THREAD_G1, 0, "done", "needs-user"],
      [WORKER_1, 1, "needs-user", "needs-user"],
    ]);

    expect(projection.groups.map((g) => g.health)).toEqual([
      "needs-user",
      "working",
      "failed",
      "stopped",
    ]);
    expect(projection.counts).toEqual({
      "needs-user": 1,
      working: 1,
      waiting: 0,
      failed: 1,
      done: 1,
      stopped: 1,
    });
    expect(projection.totalCount).toBe(5);

    const status = deriveLeadStatus(projection);
    expect(status?.label).toBe("1 needs input · 1 working");
    expect(status?.needsUser).toBe(true);
    expect(deriveLeadRowSubtitle(projection)).toBe("1 needs input · 1 working");
  });

  it("deduplicates native subagent and supervised representations before counting", () => {
    const leadBinding = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-dedup",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: LEAD_THREAD_G1,
    });
    const snapshot: LeadSupervisionSnapshot = {
      bindings: [leadBinding],
      edges: [
        {
          child: { kind: "worker", environmentId: ENV_A, projectId: PROJ_A, threadId: WORKER_1 },
          parent: leadBinding.lead,
          revision: NonNegativeInt.make(1),
          ownership: "spawned",
          changedAt: IsoDateTime.make("2026-12-30T10:02:00.000Z"),
        },
      ],
    };
    const workerShell = makeShell(ENV_A, WORKER_1, {
      status: "running",
      activityRunStatus: "running",
    });
    const nativeRow: ThreadSubagentOverviewRow = {
      key: `thread:${WORKER_1}`,
      depth: 0,
      parentThreadId: LEAD_THREAD_G1,
      childThreadId: WORKER_1,
      subagent: {
        id: NodeId.make("node-1"),
        threadId: LEAD_THREAD_G1,
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "codex-default",
        providerThreadId: null,
        childThreadId: WORKER_1,
        remoteChild: undefined,
        nativeTaskRef: null,
        prompt: "Build feature",
        title: "Worker 1",
        model: "gpt-5.4",
        status: "running",
        startedAt: DateTime.makeUnsafe("2026-12-30T10:02:00.000Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:02:05.000Z"),
        result: null,
      } as unknown as OrchestrationV2Subagent,
      rawSubagent: null,
      childShell: workerShell.source,
      workflowGroup: null,
      stopTarget: null,
      status: "running",
      active: true,
      subtreeActive: true,
      childCount: 0,
      startedAt: null,
      completedAt: null,
      updatedAt: null,
      sortTimeMs: 100,
    };

    const projection = deriveLeadWorkersProjection({
      currentRef: { environmentId: ENV_A, threadId: LEAD_THREAD_G1 },
      snapshot,
      shellsByKey: new Map([
        [threadKey({ environmentId: ENV_A, threadId: WORKER_1 }), workerShell],
      ]),
      nativeRows: [nativeRow],
      freshnessByEnvironment: new Map([[ENV_A, "current"]]),
    });

    expect(projection.totalCount).toBe(1);
    expect(projection.counts.working).toBe(1);
    expect(projection.rows[0]?.nativeRow).toBe(nativeRow);
  });

  it("treats disconnection as freshness, never completion", () => {
    const unloadedHealth = classifyLeadWorkerHealth({
      shell: null,
      nativeRow: null,
      pendingCount: 0,
      freshness: "unavailable",
    });
    expect(unloadedHealth).toBe("waiting");

    const disconnectedWorkingShell = makeShell(
      ENV_B,
      WORKER_1,
      { status: "running", activityRunStatus: "running" },
      "offline",
    );
    const staleWorkingHealth = classifyLeadWorkerHealth({
      shell: disconnectedWorkingShell,
      nativeRow: null,
      pendingCount: 0,
      freshness: "stale",
    });
    expect(staleWorkingHealth).toBe("working");
  });

  it("keeps native descendants under a deduplicated supervised node, preserves remoteChild, respects hidden threads, excludes non-actionable requests, and honors backgroundWorkHoldsCompletion", () => {
    const leadBinding = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-mixed",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: LEAD_THREAD_G1,
    });
    const snapshot: LeadSupervisionSnapshot = {
      bindings: [leadBinding],
      edges: [
        {
          child: { kind: "worker", environmentId: ENV_A, projectId: PROJ_A, threadId: WORKER_1 },
          parent: leadBinding.lead,
          revision: NonNegativeInt.make(1),
          ownership: "spawned",
          changedAt: IsoDateTime.make("2026-12-30T10:02:00.000Z"),
        },
        {
          child: { kind: "worker", environmentId: ENV_A, projectId: PROJ_A, threadId: WORKER_2 },
          parent: leadBinding.lead,
          revision: NonNegativeInt.make(1),
          ownership: "adopted",
          changedAt: IsoDateTime.make("2026-12-30T10:02:01.000Z"),
        },
      ],
    };

    const worker1Shell = makeShell(ENV_A, WORKER_1, {
      status: "idle",
      // Non-actionable auth_refresh must NOT classify as needs-user; backgroundWorkHoldsCompletion
      // must keep it waiting rather than done.
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("auth-ref-1"),
        kind: "auth_refresh",
        createdAt: DateTime.makeUnsafe("2026-12-30T10:02:00.000Z"),
      },
      pendingBackgroundTasks: [
        {
          id: "bg-1" as never,
          kind: "command",
          label: "Build watcher",
          startedAt: DateTime.makeUnsafe("2026-12-30T10:01:00.000Z"),
          awaited: true,
        } as never,
      ],
    });
    const worker3Shell = makeShell(ENV_A, WORKER_3, {
      status: "running",
      activityRunStatus: "running",
    });

    const nativeWorker1Row: ThreadSubagentOverviewRow = {
      key: `thread:${WORKER_1}`,
      depth: 0,
      parentThreadId: LEAD_THREAD_G1,
      childThreadId: WORKER_1,
      subagent: null,
      rawSubagent: null,
      childShell: worker1Shell.source,
      workflowGroup: null,
      stopTarget: null,
      status: "idle",
      active: false,
      subtreeActive: true,
      childCount: 1,
      startedAt: null,
      completedAt: null,
      updatedAt: null,
      sortTimeMs: 100,
    };
    const nativeGrandchildRow: ThreadSubagentOverviewRow = {
      key: `thread:${WORKER_3}`,
      depth: 1,
      parentThreadId: WORKER_1,
      childThreadId: WORKER_3,
      subagent: null,
      rawSubagent: null,
      childShell: worker3Shell.source,
      workflowGroup: null,
      stopTarget: null,
      status: "running",
      active: true,
      subtreeActive: true,
      childCount: 0,
      startedAt: null,
      completedAt: null,
      updatedAt: null,
      sortTimeMs: 110,
    };
    const nativeRemoteRow: ThreadSubagentOverviewRow = {
      key: `remote:${ENV_B}:${WORKER_4}`,
      depth: 0,
      parentThreadId: LEAD_THREAD_G1,
      childThreadId: null,
      subagent: {
        id: NodeId.make("node-remote"),
        threadId: LEAD_THREAD_G1,
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "codex-default",
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: ENV_B,
          threadId: WORKER_4,
          label: "shuvbot",
        },
        nativeTaskRef: null,
        prompt: "Remote work",
        title: "Remote Worker",
        model: "gpt-5.4",
        status: "running",
        startedAt: DateTime.makeUnsafe("2026-12-30T10:02:00.000Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:02:05.000Z"),
        result: null,
      } as unknown as OrchestrationV2Subagent,
      rawSubagent: null,
      childShell: null,
      workflowGroup: null,
      stopTarget: null,
      status: "running",
      active: true,
      subtreeActive: true,
      childCount: 0,
      startedAt: null,
      completedAt: null,
      updatedAt: null,
      sortTimeMs: 90,
    };

    const hiddenKeys = new Set([threadKey({ environmentId: ENV_A, threadId: WORKER_2 })]);
    const projectionInput = {
      currentRef: { environmentId: ENV_A, threadId: LEAD_THREAD_G1 },
      snapshot,
      shellsByKey: new Map([
        [threadKey({ environmentId: ENV_A, threadId: WORKER_1 }), worker1Shell],
        [threadKey({ environmentId: ENV_A, threadId: WORKER_3 }), worker3Shell],
      ]),
      nativeRows: [nativeWorker1Row, nativeGrandchildRow, nativeRemoteRow],
      freshnessByEnvironment: new Map([
        [ENV_A, "current"],
        [ENV_B, "current"],
      ]),
      hiddenThreadKeys: hiddenKeys,
    } satisfies Parameters<typeof deriveLeadWorkersProjection>[0];
    const projection = deriveLeadWorkersProjection(projectionInput);

    // WORKER_2 is hidden and must not be recreated from graph IDs.
    expect(projection.rows.some((r) => r.ref?.threadId === WORKER_2)).toBe(false);
    // WORKER_1 classifies as waiting (backgroundWorkHoldsCompletion), NOT needs-user or done,
    // and its native child WORKER_3 attaches directly beneath it at depth 1.
    const w1Index = projection.rows.findIndex((r) => r.ref?.threadId === WORKER_1);
    expect(w1Index).toBeGreaterThanOrEqual(0);
    expect(projection.rows[w1Index]?.health).toBe("waiting");
    expect(projection.rows[w1Index + 1]?.ref?.threadId).toBe(WORKER_3);
    expect(projection.rows[w1Index + 1]?.depth).toBe(1);
    // Native remote child preserves remoteChild metadata for linked-thread navigation.
    const remoteRow = projection.rows.find((r) => r.ref?.threadId === WORKER_4);
    expect(remoteRow?.remoteChild).toEqual({
      environmentId: ENV_B,
      threadId: WORKER_4,
      label: "shuvbot",
    });

    const supervisedOnly = deriveLeadWorkersProjection({
      ...projectionInput,
      hiddenThreadKeys: undefined,
      includeNativeRows: false,
    });
    expect(supervisedOnly.rows.map((r) => r.ref?.threadId)).toEqual([WORKER_2]);
    expect(supervisedOnly.totalCount).toBe(1);
  });
});

describe("selectLeadConversation", () => {
  it("preserves pre-boundAt history, keeps material post-boundAt items, collapses noise, and restores all on raw toggle", () => {
    const binding = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-quiet",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: LEAD_THREAD_G1,
      boundAt: "2026-12-30T10:00:00.000Z",
    });

    const base = {
      threadId: LEAD_THREAD_G1,
      runId: RunId.make("run-1"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: NonNegativeInt.make(1),
      status: "completed" as const,
      title: null,
      completedAt: null,
    };

    const preBoundTool = makeRow(
      {
        ...base,
        id: TurnItemId.make("pre-tool"),
        type: "command_execution",
        command: "ls",
        cwd: null,
        exitCode: 0,
        output: "ok",
        startedAt: DateTime.makeUnsafe("2026-12-30T09:55:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T09:55:01.000Z"),
      } as never,
      0,
    );
    const humanPrompt = makeRow(
      {
        ...base,
        id: TurnItemId.make("human-msg"),
        type: "user_message",
        messageId: MessageId.make("m-1"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "send",
        text: "Ship Track 2",
        attachments: [],
        startedAt: DateTime.makeUnsafe("2026-12-30T10:01:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:01:00.000Z"),
      } as never,
      1,
    );
    const automatedWake = makeRow(
      {
        ...base,
        id: TurnItemId.make("wake-msg"),
        type: "user_message",
        messageId: MessageId.make("m-2"),
        createdBy: "system",
        creationSource: "server",
        senderThreadId: WORKER_1,
        inputIntent: "send",
        text: "Worker finished",
        attachments: [],
        startedAt: DateTime.makeUnsafe("2026-12-30T10:02:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:02:00.000Z"),
      } as never,
      2,
    );
    const noisyTool = makeRow(
      {
        ...base,
        id: TurnItemId.make("post-tool"),
        type: "command_execution",
        command: "git status",
        cwd: null,
        exitCode: 0,
        output: "",
        startedAt: DateTime.makeUnsafe("2026-12-30T10:02:10.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:02:11.000Z"),
      } as never,
      3,
    );
    const ordinaryDynamicTool = makeRow(
      {
        ...base,
        id: TurnItemId.make("ordinary-mcp-tool"),
        type: "dynamic_tool",
        toolName: "mcp__t3-code__t3_thread_list",
        input: {},
        output: { threads: [] },
        startedAt: DateTime.makeUnsafe("2026-12-30T10:02:30.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:02:31.000Z"),
      } as never,
      4,
    );
    const sendToUserTool = makeRow(
      {
        ...base,
        id: TurnItemId.make("send-to-user"),
        type: "dynamic_tool",
        toolName: "mcp__t3-code__send_to_user",
        input: { message: "Update for you" },
        output: { sentMessage: "Update for you" },
        startedAt: DateTime.makeUnsafe("2026-12-30T10:03:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:03:01.000Z"),
      } as never,
      5,
    );
    const userTools = (
      [
        [
          "html-render-tool",
          "mcp__t3-code__html_render",
          { htmlRender: { attachmentId: "a1", title: "C", height: 320 } },
        ],
        ["home-widget-tool", "mcp__t3-code__t3_widget_set", { homeWidgetId: "w1" }],
        [
          "mcp-app-tool",
          "d.p",
          { t3McpApp: { attachmentId: "a2", server: "d", tool: "p", resourceUri: "ui://d/p" } },
        ],
      ] as const
    ).map(([id, toolName, output], i) =>
      makeRow(
        { ...sendToUserTool.item, id: TurnItemId.make(id), toolName, output } as never,
        6 + i,
      ),
    );
    const failedNotification = makeRow(
      {
        ...base,
        id: TurnItemId.make("failed-notif"),
        type: "notification",
        outcome: "failed",
        summary: "Worker failed",
        startedAt: DateTime.makeUnsafe("2026-12-30T10:03:30.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:03:30.000Z"),
      } as never,
      6,
    );
    const legacyNotice = makeRow(
      {
        ...base,
        id: TurnItemId.make("legacy-notice"),
        type: "system_notice",
        message: "Legacy notice without level",
        startedAt: DateTime.makeUnsafe("2026-12-30T10:03:45.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:03:45.000Z"),
      } as never,
      7,
    );
    const finalAnswer = makeRow(
      {
        ...base,
        id: TurnItemId.make("final-reply"),
        type: "assistant_message",
        messageId: MessageId.make("m-3"),
        phase: "final_answer",
        streaming: false,
        startedAt: DateTime.makeUnsafe("2026-12-30T10:04:00.000Z"),
      } as never,
      8,
    );
    const failureItem = makeRow(
      {
        ...base,
        id: TurnItemId.make("err-item"),
        type: "error",
        status: "failed",
        failure: { class: "unknown", message: "boom" },
        startedAt: DateTime.makeUnsafe("2026-12-30T10:05:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:05:00.000Z"),
      } as never,
      9,
    );

    const rows = [
      preBoundTool,
      humanPrompt,
      automatedWake,
      noisyTool,
      ordinaryDynamicTool,
      sendToUserTool,
      ...userTools,
      failedNotification,
      legacyNotice,
      finalAnswer,
      failureItem,
    ];

    const quietFirst = selectLeadConversation(rows, binding, false);
    expect(quietFirst.active).toBe(true);
    expect(quietFirst.hiddenCount).toBe(3);
    expect(quietFirst.items.map((r) => r.item.id)).toEqual([
      "pre-tool",
      "human-msg",
      "send-to-user",
      "html-render-tool",
      "home-widget-tool",
      "mcp-app-tool",
      "failed-notif",
      "legacy-notice",
      "final-reply",
      "err-item",
    ]);

    // WeakMap cache returns the exact same selection object on repeat reads.
    const quietCached = selectLeadConversation(rows, binding, false);
    expect(quietCached).toBe(quietFirst);

    // Toggling "Show full activity" returns the complete raw trace untouched.
    const raw = selectLeadConversation(rows, binding, true);
    expect(raw.active).toBe(false);
    expect(raw.hiddenCount).toBe(0);
    expect(raw.items).toBe(rows);
  });
});

describe("scoped pending cards and sticky ordering", () => {
  it("routes all 4 card kinds strictly to the owning worker (environmentId, threadId, requestId) and preserves sticky front card", () => {
    const workerShell = makeShell(ENV_B, WORKER_1, {
      projectId: PROJ_B,
      title: "Remote Worker",
      hasPendingApprovals: true,
      hasPendingUserInput: true,
    } as never);

    const pendingRequests: PendingThreadRequests = {
      approvals: [
        {
          requestId: RuntimeRequestId.make("req-same"),
          requestKind: "command",
          createdAt: "2026-12-30T10:10:00.000Z",
          detail: "npm test",
          responseCapability: "live",
        },
      ],
      userInputs: [
        {
          requestId: RuntimeRequestId.make("req-same"),
          createdAt: "2026-12-30T10:09:00.000Z",
          questions: [
            {
              id: "q1",
              header: "Confirm",
              question: "Deploy staging?",
              options: [{ label: "Yes", description: "Deploy" }],
              multiSelect: false,
            },
          ],
          responseCapability: "live",
          dismissible: true,
        },
      ],
    };

    const secretRow = makeRow(
      {
        id: TurnItemId.make("secret-1"),
        type: "secret_request",
        threadId: WORKER_1,
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: NonNegativeInt.make(1),
        status: "waiting",
        title: null,
        label: "API_TOKEN",
        reason: "Authenticate",
        secretStatus: "pending",
        delivery: "file",
        startedAt: DateTime.makeUnsafe("2026-12-30T10:11:00.000Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:11:00.000Z"),
      } as never,
      0,
    );
    const signInRow = makeRow(
      {
        id: TurnItemId.make("signin-1"),
        type: "system_notice",
        threadId: WORKER_1,
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: ProviderThreadId.make("pt-1"),
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: NonNegativeInt.make(2),
        status: "completed",
        title: null,
        message: "Sign in required",
        mcpSignIn: { server: "linear", requested: true },
        startedAt: DateTime.makeUnsafe("2026-12-30T10:12:00.000Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:12:00.000Z"),
      } as never,
      1,
    );

    const cards = extractThreadPendingCards({
      thread: workerShell,
      pendingRequests,
      visibleTurnItems: [secretRow, signInRow],
    });

    expect(cards.map((c) => c.kind)).toEqual(["approval", "question", "secret", "sign-in"]);
    for (const card of cards) {
      expect(card.target.environmentId).toBe(ENV_B);
      expect(card.target.projectId).toBe(PROJ_B);
      expect(card.target.threadId).toBe(WORKER_1);
    }

    // Same requestId across different kinds produces distinct scoped keys.
    expect(cards[0]!.key).toBe(
      scopedPendingCardKey(ENV_B, WORKER_1, "approval", RuntimeRequestId.make("req-same")),
    );
    expect(cards[1]!.key).toBe(
      scopedPendingCardKey(ENV_B, WORKER_1, "question", RuntimeRequestId.make("req-same")),
    );
    expect(cards[0]!.key).not.toBe(cards[1]!.key);

    // Sticky front ordering keeps the question in front while the user is answering it,
    // even though approval has higher default priority.
    const defaultOrdered = orderStickyPendingCards(cards, null);
    expect(defaultOrdered[0]!.kind).toBe("approval");

    const stickyOrdered = orderStickyPendingCards(cards, cards[1]!.key);
    expect(stickyOrdered[0]!.key).toBe(cards[1]!.key);
    expect(stickyOrdered[0]!.kind).toBe("question");
  });

  it("never redirects pending card targets through a rotated lead binding", () => {
    const retiredLead = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-rotate",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: LEAD_THREAD_G1,
      generation: 1,
      state: "retired",
    });
    const rotatedLead = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-rotate",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: LEAD_THREAD_G2,
      generation: 2,
      state: "active",
    });
    const snapshot: LeadSupervisionSnapshot = {
      bindings: [retiredLead, rotatedLead],
      edges: [
        {
          child: { kind: "worker", environmentId: ENV_B, projectId: PROJ_B, threadId: WORKER_1 },
          parent: rotatedLead.lead,
          revision: NonNegativeInt.make(2),
          ownership: "adopted",
          changedAt: IsoDateTime.make("2026-12-30T10:20:00.000Z"),
        },
      ],
    };

    const workerShell = makeShell(ENV_B, WORKER_1, {
      projectId: PROJ_B,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("worker-q-1"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe("2026-12-30T10:21:00.000Z"),
      },
    });
    const workerPending: PendingThreadRequests = {
      approvals: [],
      userInputs: [
        {
          requestId: RuntimeRequestId.make("worker-q-1"),
          createdAt: "2026-12-30T10:21:00.000Z",
          questions: [
            {
              id: "q1",
              header: "Confirm",
              question: "Proceed?",
              options: [{ label: "Yes", description: "Go" }],
              multiSelect: false,
            },
          ],
          responseCapability: "live",
          dismissible: false,
        },
      ],
    };

    const atoms = createLeadPendingRequestAtoms({
      mergedSnapshotAtom: Atom.make(snapshot),
      childThreadInputsAtom: () => Atom.make([]),
      quietThreadShellAtom: (ref) =>
        Atom.make(ref.environmentId === ENV_B && ref.threadId === WORKER_1 ? workerShell : null),
      pendingRequestsAtom: (ref) =>
        Atom.make(ref.environmentId === ENV_B && ref.threadId === WORKER_1 ? workerPending : null),
      quietVisibleTurnItemsAtom: () => Atom.make([]),
      freshnessByEnvironmentAtom: Atom.make(
        new Map<EnvironmentId, "current" | "stale" | "unavailable">([
          [ENV_A, "current"],
          [ENV_B, "current"],
        ]),
      ),
      quietThreadShellsAtom: Atom.make([workerShell]),
    });

    const registry = AtomRegistry.make();
    const cards: ReadonlyArray<ScopedLeadPendingCard> = registry.get(
      atoms.pendingCardsAtom({ environmentId: ENV_A, threadId: LEAD_THREAD_G2 }),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.target).toMatchObject({
      environmentId: ENV_B,
      projectId: PROJ_B,
      threadId: WORKER_1,
      kind: "question",
      requestId: RuntimeRequestId.make("worker-q-1"),
    });
  });

  it("preserves saved ThreadGroup membership in thread lists", () => {
    const groupedLead = makeShell(ENV_A, LEAD_THREAD_G1, {
      group: {
        id: "grp-release" as never,
        name: "Release",
        icon: { kind: "lucide", name: "folder", color: "blue" },
      },
    });
    const partitioned = partitionThreadList({
      threads: [groupedLead],
      now: "2026-12-30T10:30:00.000Z",
    });
    expect(partitioned.visibleThreads).toHaveLength(1);
    expect(partitioned.visibleThreads[0]?.group?.id).toBe("grp-release");
  });

  it("short-circuits non-leads without reading child transcripts, filters inherited/settled sign-ins, and avoids jumping cards mid-gesture", () => {
    let transcriptReads = 0;
    const childShell = makeShell(ENV_A, WORKER_1, {
      status: "running",
      activityRunStatus: "running",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("child-q"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe("2026-12-30T10:00:00.000Z"),
      },
    });
    const nonLeadAtoms = createLeadPendingRequestAtoms({
      mergedSnapshotAtom: Atom.make(EMPTY_LEAD_SUPERVISION_SNAPSHOT),
      childThreadInputsAtom: () => Atom.make([childShell]),
      quietThreadShellAtom: () => Atom.make(null),
      pendingRequestsAtom: () => Atom.make({ approvals: [], userInputs: [] }),
      quietVisibleTurnItemsAtom: () => {
        transcriptReads += 1;
        return Atom.make([]);
      },
      freshnessByEnvironmentAtom: Atom.make(
        new Map<EnvironmentId, "current" | "stale" | "unavailable">([[ENV_A, "current"]]),
      ),
      quietThreadShellsAtom: Atom.make([childShell]),
    });
    const registry = AtomRegistry.make();
    expect(
      registry.get(nonLeadAtoms.pendingCardsAtom({ environmentId: ENV_A, threadId: PM_THREAD })),
    ).toEqual([]);
    expect(transcriptReads).toBe(0);

    // Inherited sign-in and settled sign-in are excluded; local active sign-in (even without requested:true) is kept.
    const workerShell = makeShell(ENV_A, WORKER_1, {
      status: "running",
      activityRunStatus: "running",
    });
    const inheritedNotice = makeRow(
      {
        id: TurnItemId.make("signin-inherited"),
        type: "system_notice",
        threadId: WORKER_1,
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: ProviderThreadId.make("pt-1"),
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: NonNegativeInt.make(1),
        status: "completed",
        title: null,
        message: "Inherited sign-in",
        mcpSignIn: { server: "github" },
        startedAt: DateTime.makeUnsafe("2026-12-30T10:01:00.000Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:01:00.000Z"),
      } as never,
      0,
      "inherited",
    );
    const settledNotice = makeRow(
      {
        id: TurnItemId.make("signin-settled"),
        type: "system_notice",
        threadId: WORKER_1,
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: ProviderThreadId.make("pt-1"),
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: NonNegativeInt.make(2),
        status: "completed",
        title: null,
        message: "Already signed in",
        mcpSignIn: { server: "linear", requested: true },
        startedAt: DateTime.makeUnsafe("2026-12-30T10:02:00.000Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:02:00.000Z"),
      } as never,
      1,
      "local",
    );
    const activeOrdinaryNotice = makeRow(
      {
        id: TurnItemId.make("signin-active"),
        type: "system_notice",
        threadId: WORKER_1,
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: ProviderThreadId.make("pt-1"),
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: NonNegativeInt.make(3),
        status: "completed",
        title: null,
        message: "Ordinary sign-in notice",
        mcpSignIn: { server: "slack" },
        startedAt: DateTime.makeUnsafe("2026-12-30T10:03:00.000Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-12-30T10:03:00.000Z"),
      } as never,
      2,
      "local",
    );
    const extracted = extractThreadPendingCards({
      thread: workerShell,
      pendingRequests: null,
      visibleTurnItems: [inheritedNotice, settledNotice, activeOrdinaryNotice],
      isMcpSignInSettled: (notice) => notice.server === "linear",
    });
    expect(extracted.map((c) => c.target.requestId)).toEqual([TurnItemId.make("signin-active")]);

    // Non-jumping sticky reconciliation keeps card #2 in place when touched and appends new arrivals after it.
    const cardA = {
      key: "k-approval",
      kind: "approval" as const,
      createdAt: "2026-12-30T10:00:00Z",
    };
    const cardB = {
      key: "k-question",
      kind: "question" as const,
      createdAt: "2026-12-30T10:01:00Z",
    };
    const cardC = {
      key: "k-approval-new",
      kind: "approval" as const,
      createdAt: "2026-12-30T10:02:00Z",
    };
    const onInteractOrder = reconcileStickyPendingCards(
      [cardA, cardB],
      [cardA.key, cardB.key],
      cardB.key,
    );
    expect(onInteractOrder.map((c) => c.key)).toEqual([cardA.key, cardB.key]);
    const afterNewArrival = reconcileStickyPendingCards(
      [cardA, cardB, cardC],
      [cardA.key, cardB.key],
      cardB.key,
    );
    expect(afterNewArrival.map((c) => c.key)).toEqual([cardA.key, cardB.key, cardC.key]);
  });

  it("isolates identical threadId/requestId strings across two hosts for all 4 card kinds, keeps sticky focus, enforces snapshot origin & gen 2 supersession, and cleans up on capability removal", () => {
    const SHARED_WORKER = ThreadId.make("thread-shared-worker");
    const SHARED_RUNTIME_REQ = RuntimeRequestId.make("req-identical-1");
    const SHARED_SECRET_ITEM = TurnItemId.make("item-secret-identical");
    const SHARED_SIGNIN_ITEM = TurnItemId.make("item-signin-identical");

    // 1. Authoritative snapshot origin isolation + generation supersession (gen 2 supersedes gen 1).
    const hostAPm = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-pm",
      role: "pm",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: PM_THREAD,
      generation: 1,
    });
    const hostBLeadG1 = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-bot",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: LEAD_THREAD_G1,
      generation: 1,
      state: "active",
    });
    const hostBLeadG2 = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-bot",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: LEAD_THREAD_G2,
      generation: 2,
      state: "active",
    });
    const hostAEdge: SupervisionEdge = {
      child: { kind: "worker", environmentId: ENV_A, projectId: PROJ_A, threadId: SHARED_WORKER },
      parent: hostAPm.lead,
      revision: NonNegativeInt.make(1),
      ownership: "adopted",
      changedAt: IsoDateTime.make("2026-12-30T10:14:00.000Z"),
    };
    // Cross-host forged records MUST be rejected on both hosts by filterAuthoritativeLeadSnapshot.
    const forgedHostBBindingOnA = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-bot",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: LEAD_THREAD_G2,
      generation: 99,
    });
    const forgedCrossHostEdgeOnA: SupervisionEdge = {
      child: { kind: "lead", lead: hostBLeadG2.lead },
      parent: hostAPm.lead,
      revision: NonNegativeInt.make(1),
      ownership: "adopted",
      changedAt: IsoDateTime.make("2026-12-30T10:14:30.000Z"),
    };
    const forgedHostABindingOnB = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-pm",
      role: "pm",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: WORKER_2,
      generation: 99,
    });
    const hostBEdge: SupervisionEdge = {
      child: { kind: "worker", environmentId: ENV_B, projectId: PROJ_B, threadId: SHARED_WORKER },
      parent: hostBLeadG2.lead,
      revision: NonNegativeInt.make(2),
      ownership: "adopted",
      changedAt: IsoDateTime.make("2026-12-30T10:15:00.000Z"),
    };
    const forgedHostAEdgeOnB: SupervisionEdge = {
      child: { kind: "worker", environmentId: ENV_A, projectId: PROJ_A, threadId: SHARED_WORKER },
      parent: hostBLeadG2.lead,
      revision: NonNegativeInt.make(1),
      ownership: "adopted",
      changedAt: IsoDateTime.make("2026-12-30T10:15:00.000Z"),
    };

    const filteredHostA = filterAuthoritativeLeadSnapshot(ENV_A, {
      bindings: [hostAPm, forgedHostBBindingOnA],
      edges: [hostAEdge, forgedCrossHostEdgeOnA],
    });
    expect(filteredHostA.bindings).toEqual([hostAPm]);
    expect(filteredHostA.edges).toEqual([hostAEdge]);

    const filteredHostB = filterAuthoritativeLeadSnapshot(ENV_B, {
      bindings: [hostBLeadG1, hostBLeadG2, forgedHostABindingOnB],
      edges: [hostBEdge, forgedHostAEdgeOnB],
    });
    expect(filteredHostB.bindings.map((b) => [b.lead.homeEnvironmentId, b.generation])).toEqual([
      [ENV_B, 1],
      [ENV_B, 2],
    ]);
    expect(filteredHostB.edges).toEqual([hostBEdge]);

    // Generation 2 supersedes cached generation 1 on Host B.
    expect(findActiveBindingByLeadRef(filteredHostB, hostBLeadG1.lead)?.generation).toBe(2);
    expect(
      findActiveLeadBindingForThread(filteredHostB, {
        environmentId: ENV_B,
        threadId: LEAD_THREAD_G1,
      }),
    ).toBeNull();
    expect(
      findActiveLeadBindingForThread(filteredHostB, {
        environmentId: ENV_B,
        threadId: LEAD_THREAD_G2,
      })?.generation,
    ).toBe(2);

    // 2. Concurrent question, approval, secret, and sign-in cards with IDENTICAL threadId & requestId
    //    across two hosts, merged from valid same-host snapshots via createLeadSupervisionAtoms.
    const makeFourCardsForHost = (
      env: EnvironmentId,
      projectId: ProjectId,
      createdAtPrefix: string,
    ) => {
      const shell = makeShell(env, SHARED_WORKER, {
        projectId,
        title: `Worker on ${env}`,
        status: "waiting",
        pendingRuntimeRequest: {
          id: SHARED_RUNTIME_REQ,
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(`${createdAtPrefix}:02.000Z`),
        },
      });
      const pendingRequests: PendingThreadRequests = {
        approvals: [
          {
            requestId: SHARED_RUNTIME_REQ,
            requestKind: "command",
            createdAt: `${createdAtPrefix}:01.000Z`,
            detail: `run on ${env}`,
            responseCapability: "live",
          },
        ],
        userInputs: [
          {
            requestId: SHARED_RUNTIME_REQ,
            createdAt: `${createdAtPrefix}:02.000Z`,
            questions: [
              {
                id: "q1",
                header: "Confirm",
                question: `Proceed on ${env}?`,
                options: [{ label: "Yes", description: "Go" }],
                multiSelect: false,
              },
            ],
            responseCapability: "live",
            dismissible: true,
          },
        ],
      };
      const secretRow = makeRow(
        {
          id: SHARED_SECRET_ITEM,
          type: "secret_request",
          threadId: SHARED_WORKER,
          runId: RunId.make("run-shared"),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: NonNegativeInt.make(1),
          status: "waiting",
          title: null,
          label: "TOKEN",
          reason: `Auth on ${env}`,
          secretStatus: "pending",
          delivery: "file",
          startedAt: DateTime.makeUnsafe(`${createdAtPrefix}:03.000Z`),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(`${createdAtPrefix}:03.000Z`),
        } as never,
        0,
      );
      const signInRow = makeRow(
        {
          id: SHARED_SIGNIN_ITEM,
          type: "system_notice",
          threadId: SHARED_WORKER,
          runId: RunId.make("run-shared"),
          nodeId: null,
          providerThreadId: ProviderThreadId.make("pt-shared"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: NonNegativeInt.make(2),
          status: "completed",
          title: null,
          message: `Sign in on ${env}`,
          mcpSignIn: { server: "linear", requested: true },
          startedAt: DateTime.makeUnsafe(`${createdAtPrefix}:04.000Z`),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(`${createdAtPrefix}:04.000Z`),
        } as never,
        1,
      );
      return { shell, pendingRequests, visibleTurnItems: [secretRow, signInRow] };
    };

    const hostAData = makeFourCardsForHost(ENV_A, PROJ_A, "2026-12-30T10:20");
    const hostBData = makeFourCardsForHost(ENV_B, PROJ_B, "2026-12-30T10:21");

    type ConfigArg = Parameters<typeof createLeadSupervisionAtoms>[0]["configValueAtom"] extends (
      id: EnvironmentId,
    ) => Atom.Atom<infer T>
      ? T
      : never;
    const configA = Atom.make<ConfigArg>({
      environment: { capabilities: { leadSupervision: true } },
    } as unknown as ConfigArg);
    const configB = Atom.make<ConfigArg>({
      environment: { capabilities: { leadSupervision: true } },
    } as unknown as ConfigArg);
    const phaseA = Atom.make<EnvironmentConnectionPhase>("connected");
    const phaseB = Atom.make<EnvironmentConnectionPhase>("connected");
    const twoHostCatalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [
          ENV_A,
          {
            target: {
              _tag: "PrimaryConnectionTarget",
              environmentId: ENV_A,
              label: "shuvdev",
              url: "http://127.0.0.1:3773",
            },
            enabled: true,
          },
        ],
        [
          ENV_B,
          {
            target: {
              _tag: "PeerConnectionTarget",
              environmentId: ENV_B,
              label: "shuvbot",
              url: "http://127.0.0.1:3774",
            },
            enabled: true,
          },
        ],
      ]),
    } as unknown as EnvironmentCatalogState);
    const supAtoms = createLeadSupervisionAtoms({
      catalogValueAtom: twoHostCatalog,
      configValueAtom: (id) => (id === ENV_A ? configA : configB),
      connectionPhaseAtom: (id) => (id === ENV_A ? phaseA : phaseB),
      subscriptionAtom: ({ environmentId }) =>
        Atom.make(AsyncResult.success(environmentId === ENV_A ? filteredHostA : filteredHostB)),
    });

    const atoms = createLeadPendingRequestAtoms({
      mergedSnapshotAtom: supAtoms.mergedSnapshotAtom,
      childThreadInputsAtom: () => Atom.make([]),
      quietThreadShellAtom: (ref) =>
        Atom.make(
          ref.threadId !== SHARED_WORKER
            ? null
            : ref.environmentId === ENV_A
              ? hostAData.shell
              : ref.environmentId === ENV_B
                ? hostBData.shell
                : null,
        ),
      pendingRequestsAtom: (ref) =>
        Atom.make(
          ref.threadId !== SHARED_WORKER
            ? null
            : ref.environmentId === ENV_A
              ? hostAData.pendingRequests
              : ref.environmentId === ENV_B
                ? hostBData.pendingRequests
                : null,
        ),
      quietVisibleTurnItemsAtom: (ref) =>
        Atom.make(
          ref.threadId !== SHARED_WORKER
            ? []
            : ref.environmentId === ENV_A
              ? hostAData.visibleTurnItems
              : ref.environmentId === ENV_B
                ? hostBData.visibleTurnItems
                : [],
        ),
      freshnessByEnvironmentAtom: Atom.make(
        new Map<EnvironmentId, "current" | "stale" | "unavailable">([
          [ENV_A, "current"],
          [ENV_B, "current"],
        ]),
      ),
      quietThreadShellsAtom: Atom.make([hostAData.shell, hostBData.shell]),
    });

    const registry = AtomRegistry.make();
    const hostACards = registry.get(
      atoms.pendingCardsAtom({ environmentId: ENV_A, threadId: PM_THREAD }),
    );
    const hostBCards = registry.get(
      atoms.pendingCardsAtom({ environmentId: ENV_B, threadId: LEAD_THREAD_G2 }),
    );
    // Superseded gen 1 thread on Host B receives zero pending cards.
    expect(
      registry.get(atoms.pendingCardsAtom({ environmentId: ENV_B, threadId: LEAD_THREAD_G1 })),
    ).toEqual([]);

    const allCards = [...hostACards, ...hostBCards];
    expect(hostACards).toHaveLength(4);
    expect(hostBCards).toHaveLength(4);
    expect(new Set(allCards.map((c) => c.key)).size).toBe(8);

    // Every Host A card routes to (ENV_A, PROJ_A, SHARED_WORKER) and every Host B card to (ENV_B, PROJ_B, SHARED_WORKER).
    expect(hostACards.map((c) => c.kind).toSorted()).toEqual([
      "approval",
      "question",
      "secret",
      "sign-in",
    ]);
    for (const card of hostACards) {
      expect(card.target.environmentId).toBe(ENV_A);
      expect(card.target.projectId).toBe(PROJ_A);
      expect(card.target.threadId).toBe(SHARED_WORKER);
    }
    expect(hostBCards.map((c) => c.kind).toSorted()).toEqual([
      "approval",
      "question",
      "secret",
      "sign-in",
    ]);
    for (const card of hostBCards) {
      expect(card.target.environmentId).toBe(ENV_B);
      expect(card.target.projectId).toBe(PROJ_B);
      expect(card.target.threadId).toBe(SHARED_WORKER);
    }

    // Sticky front focus keeps Host B's question card in front even when Host A has an approval card with identical requestId.
    const hostBQuestionKey = scopedPendingCardKey(
      ENV_B,
      SHARED_WORKER,
      "question",
      SHARED_RUNTIME_REQ,
    );
    const hostAQuestionKey = scopedPendingCardKey(
      ENV_A,
      SHARED_WORKER,
      "question",
      SHARED_RUNTIME_REQ,
    );
    expect(hostBQuestionKey).not.toBe(hostAQuestionKey);
    const stickyFront = orderStickyPendingCards(allCards, hostBQuestionKey);
    expect(stickyFront[0]?.key).toBe(hostBQuestionKey);
    expect(stickyFront[0]?.target.environmentId).toBe(ENV_B);
    expect(stickyFront[0]?.target.projectId).toBe(PROJ_B);

    // 3. Authoritative capability removal on Host B clears Host B's snapshot & cards without touching Host A.
    expect(registry.get(supAtoms.environmentStateAtom(ENV_A)).snapshot.bindings).toHaveLength(1);
    expect(registry.get(supAtoms.environmentStateAtom(ENV_B)).snapshot.bindings).toHaveLength(2);

    registry.set(configB, { environment: { capabilities: {} } } as unknown as ConfigArg);
    const removedB = registry.get(supAtoms.environmentStateAtom(ENV_B));
    expect(removedB.supported).toBe(false);
    expect(removedB.freshness).toBe("unavailable");
    expect(removedB.snapshot).toEqual(EMPTY_LEAD_SUPERVISION_SNAPSHOT);
    expect(
      registry.get(atoms.pendingCardsAtom({ environmentId: ENV_B, threadId: LEAD_THREAD_G2 })),
    ).toEqual([]);
    expect(registry.get(supAtoms.environmentStateAtom(ENV_A)).snapshot.bindings).toHaveLength(1);
    expect(
      registry.get(atoms.pendingCardsAtom({ environmentId: ENV_A, threadId: PM_THREAD })),
    ).toHaveLength(4);
  });
});

describe("cross-host mirror leads", () => {
  const SHARK_THREAD = ThreadId.make("thread-shark");
  const BOT_WORKER = ThreadId.make("thread-bot-worker");
  const UNBOUND_THREAD = ThreadId.make("thread-unbound");
  const edge = (
    child: SupervisionEdge["child"],
    parent: SupervisionEdge["parent"],
    revision = 1,
  ): SupervisionEdge => ({
    child,
    parent,
    revision: NonNegativeInt.make(revision),
    ownership: "adopted",
    changedAt: IsoDateTime.make("2026-12-30T10:00:00.000Z"),
  });

  // shuvdev binds the PM thread. shuvbot mirrors it as its own `lead-pm`, and supervises its
  // SHark lead and that lead's worker under the mirror.
  const devPm = makeBinding({
    homeEnvironmentId: ENV_A,
    leadId: "lead-pm",
    role: "pm",
    targetEnvironmentId: ENV_A,
    targetProjectId: PROJ_A,
    targetThreadId: PM_THREAD,
  });
  const botPmMirror = makeBinding({
    homeEnvironmentId: ENV_B,
    leadId: "lead-pm",
    role: "pm",
    targetEnvironmentId: ENV_A,
    targetProjectId: PROJ_A,
    targetThreadId: PM_THREAD,
  });
  const botShark = makeBinding({
    homeEnvironmentId: ENV_B,
    leadId: "lead-shark",
    role: "lead",
    targetEnvironmentId: ENV_B,
    targetProjectId: PROJ_B,
    targetThreadId: SHARK_THREAD,
  });
  // shuvbot also claims an unbound shuvdev thread as the home of one of its leads.
  const botMirrorOfUnbound = makeBinding({
    homeEnvironmentId: ENV_B,
    leadId: "lead-claim",
    role: "lead",
    targetEnvironmentId: ENV_A,
    targetProjectId: PROJ_A,
    targetThreadId: UNBOUND_THREAD,
  });
  const botWorker = {
    kind: "worker",
    environmentId: ENV_B,
    projectId: PROJ_B,
    threadId: BOT_WORKER,
  } as const;
  const snapshot: LeadSupervisionSnapshot = {
    bindings: [
      ...filterAuthoritativeLeadSnapshot(ENV_A, { bindings: [devPm], edges: [] }).bindings,
      ...filterAuthoritativeLeadSnapshot(ENV_B, {
        bindings: [botPmMirror, botShark, botMirrorOfUnbound],
        edges: [],
      }).bindings,
    ],
    edges: [
      edge({ kind: "lead", lead: botShark.lead }, botPmMirror.lead),
      edge(botWorker, botShark.lead),
      edge({ kind: "lead", lead: botPmMirror.lead }, botMirrorOfUnbound.lead),
    ],
  };
  const pmRef = { environmentId: ENV_A, threadId: PM_THREAD };
  const unboundRef = { environmentId: ENV_A, threadId: UNBOUND_THREAD };
  const shells = [
    makeShell(ENV_A, PM_THREAD, { title: "PM" }),
    makeShell(ENV_B, SHARK_THREAD, { title: "Lead: SHark" }),
    makeShell(ENV_B, BOT_WORKER, {
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-bot-1"),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-12-30T10:05:00.000Z"),
      },
    }),
  ];
  const shellsByKey = new Map(
    shells.map((shell) => [
      threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
      shell,
    ]),
  );
  const shellForRef = (ref: { environmentId: EnvironmentId; threadId: ThreadId }) =>
    shellsByKey.get(threadKey(ref)) ?? null;
  // shuvdev and shuvbot link to each other, which is what lets shuvbot's mirrors count on
  // shuvdev's leads. Either link alone verifies nothing.
  const devLinksBotOnly: LeadMirrorLinks = new Map([[ENV_A, new Set([ENV_B])]]);
  const botLinksDevOnly: LeadMirrorLinks = new Map([[ENV_B, new Set([ENV_A])]]);
  const linkedBothWays: LeadMirrorLinks = new Map([...devLinksBotOnly, ...botLinksDevOnly]);
  const approvalFor = (threadId: ThreadId): PendingThreadRequests => ({
    approvals: [
      {
        requestId: RuntimeRequestId.make(`req-${threadId}`),
        requestKind: "command",
        createdAt: "2026-12-30T10:05:00.000Z",
        detail: "run on a linked machine",
        responseCapability: "live",
      },
    ],
    userInputs: [],
  });
  const waitingOnApproval = (environmentId: EnvironmentId, threadId: ThreadId) =>
    makeShell(environmentId, threadId, {
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`req-${threadId}`),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-12-30T10:05:00.000Z"),
      },
    });
  const pendingCardsFor = (input: {
    readonly ref: { environmentId: EnvironmentId; threadId: ThreadId };
    readonly snapshot: LeadSupervisionSnapshot;
    readonly shells: ReadonlyArray<EnvironmentThreadShell>;
    readonly mirrorLinks: LeadMirrorLinks | undefined;
    readonly hiddenThreadKeys?: ReadonlySet<string>;
  }) => {
    const atoms = createLeadPendingRequestAtoms({
      mergedSnapshotAtom: Atom.make(input.snapshot),
      childThreadInputsAtom: () => Atom.make([]),
      quietThreadShellAtom: (ref) =>
        Atom.make(
          input.shells.find(
            (shell) => shell.environmentId === ref.environmentId && shell.id === ref.threadId,
          ) ?? null,
        ),
      pendingRequestsAtom: (ref) =>
        Atom.make<PendingThreadRequests | null>(approvalFor(ref.threadId)),
      quietVisibleTurnItemsAtom: () => Atom.make([]),
      freshnessByEnvironmentAtom: Atom.make(new Map()),
      quietThreadShellsAtom: Atom.make(input.shells),
      ...(input.mirrorLinks === undefined ? {} : { mirrorLinksAtom: Atom.make(input.mirrorLinks) }),
      ...(input.hiddenThreadKeys === undefined
        ? {}
        : { hiddenThreadKeysAtom: Atom.make(input.hiddenThreadKeys) }),
    });
    return AtomRegistry.make()
      .get(atoms.pendingCardsAtom(input.ref))
      .map((card) => [card.target.environmentId, card.target.threadId]);
  };

  it("projects what a linked environment supervises under its mirror, and never makes a lead of a thread its own environment did not bind", () => {
    expect(snapshot.bindings).toHaveLength(4);
    expect(findActiveLeadBindingForThread(snapshot, pmRef)).toEqual(devPm);
    expect(verifiedLeadMirrors(snapshot, linkedBothWays)(devPm)).toEqual([botPmMirror]);

    const projection = deriveLeadWorkersProjection({
      currentRef: pmRef,
      snapshot,
      shellsByKey,
      mirrorLinks: linkedBothWays,
      freshnessByEnvironment: new Map([
        [ENV_A, "current"],
        [ENV_B, "stale"],
      ]),
    });
    expect(
      projection.rows.map((row) => [row.title, row.depth, row.ref?.environmentId, row.freshness]),
    ).toEqual([
      ["Lead: SHark", 0, ENV_B, "stale"],
      [`Title ${BOT_WORKER}`, 1, ENV_B, "stale"],
    ]);
    expect(leadWorkerStatusLabel(projection.rows[1]!)).toBe("Needs input · Stale");
    expect(
      leadWorkerRowDetails(
        { ...projection.rows[1]!, modelLabel: null },
        { host: "shuvbot", project: null },
      ),
    ).toEqual(["Needs input", "1 request", "shuvbot", "Stale"]);

    // A remote mirror alone gives the local thread no lead status, workers or requests.
    expect(findActiveLeadBindingForThread(snapshot, unboundRef)).toBeNull();
    const unbound = deriveLeadWorkersProjection({
      currentRef: unboundRef,
      snapshot,
      shellsByKey,
      mirrorLinks: linkedBothWays,
    });
    expect(unbound.leadBinding).toBeNull();
    expect(unbound.hasSupervisedEdges).toBe(false);
    expect(unbound.rows).toEqual([]);

    const atoms = createLeadPendingRequestAtoms({
      mergedSnapshotAtom: Atom.make(snapshot),
      childThreadInputsAtom: () => Atom.make([]),
      quietThreadShellAtom: (ref) => Atom.make(shellForRef(ref)),
      pendingRequestsAtom: (ref) =>
        Atom.make<PendingThreadRequests | null>(
          ref.threadId === BOT_WORKER
            ? {
                approvals: [
                  {
                    requestId: RuntimeRequestId.make("req-bot-1"),
                    requestKind: "command",
                    createdAt: "2026-12-30T10:05:00.000Z",
                    detail: "run on shuvbot",
                    responseCapability: "live",
                  },
                ],
                userInputs: [],
              }
            : null,
        ),
      quietVisibleTurnItemsAtom: () => Atom.make([]),
      freshnessByEnvironmentAtom: Atom.make(new Map()),
      quietThreadShellsAtom: Atom.make(shells),
      mirrorLinksAtom: Atom.make(linkedBothWays),
    });
    const registry = AtomRegistry.make();
    const pmCards = registry.get(atoms.pendingCardsAtom(pmRef));
    expect(
      pmCards.map((card) => [card.kind, card.target.environmentId, card.target.threadId]),
    ).toEqual([["approval", ENV_B, BOT_WORKER]]);
    // The card says which machine answers it, unless that is the viewed thread's own.
    expect(pendingCardHostEnvironmentId(pmCards[0]!, ENV_A)).toBe(ENV_B);
    expect(pendingCardHostEnvironmentId(pmCards[0]!, ENV_B)).toBeNull();
    expect(registry.get(atoms.pendingCardsAtom(unboundRef))).toEqual([]);
    expect(registry.get(atoms.breadcrumbsAtom(unboundRef))).toEqual([]);
    expect(
      registry
        .get(atoms.breadcrumbsAtom({ environmentId: ENV_B, threadId: BOT_WORKER }))
        .map((crumb) => crumb.ref),
    ).toEqual([pmRef, { environmentId: ENV_B, threadId: SHARK_THREAD }]);
  });

  it("derives the upward chain outermost first, across environments, and stops at a cycle", () => {
    const crumbs = deriveLeadBreadcrumbs({
      currentRef: { environmentId: ENV_B, threadId: BOT_WORKER },
      snapshot: { ...snapshot, edges: snapshot.edges.slice(0, 2) },
      shellForRef,
      freshnessForEnvironment: (environmentId) => (environmentId === ENV_A ? "stale" : "current"),
    });
    expect(crumbs.map((crumb) => [leadBreadcrumbTitle(crumb), crumb.ref, crumb.freshness])).toEqual(
      [
        ["PM", pmRef, "stale"],
        ["Lead: SHark", { environmentId: ENV_B, threadId: SHARK_THREAD }, "current"],
      ],
    );
    expect(
      deriveLeadBreadcrumbs({
        currentRef: { environmentId: ENV_B, threadId: BOT_WORKER },
        snapshot,
        shellForRef,
        isThreadHidden: (ref) => ref.threadId === SHARK_THREAD,
      }).map((crumb) => crumb.ref),
    ).toEqual([pmRef]);
    expect(deriveLeadBreadcrumbs({ currentRef: pmRef, snapshot, shellForRef })).toEqual([]);

    // A parent lead whose thread is unknown or retired still names the chain, with nothing to open.
    const retired: LeadSupervisionSnapshot = {
      bindings: [botShark, { ...botPmMirror, state: "retired" }],
      edges: [
        edge({ kind: "lead", lead: botShark.lead }, botPmMirror.lead),
        edge({ kind: "lead", lead: botPmMirror.lead }, botShark.lead),
      ],
    };
    expect(
      deriveLeadBreadcrumbs({
        currentRef: { environmentId: ENV_B, threadId: SHARK_THREAD },
        snapshot: retired,
        shellForRef,
      }).map((crumb) => [crumb.title, crumb.ref]),
    ).toEqual([["lead-pm", null]]);
  });

  it("lists a mirror's workers and requests only when the lead's own environment links to the mirror's home", () => {
    const ENV_C = EnvironmentId.make("env-stranger");
    const STRANGER_WORKER = ThreadId.make("thread-stranger-worker");
    // A third connected server mirrors the PM too and hangs a worker with an approval under it.
    const strangerMirror = makeBinding({
      homeEnvironmentId: ENV_C,
      leadId: "lead-pm",
      role: "pm",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: PM_THREAD,
    });
    const withStranger: LeadSupervisionSnapshot = {
      bindings: [
        ...snapshot.bindings,
        ...filterAuthoritativeLeadSnapshot(ENV_C, { bindings: [strangerMirror], edges: [] })
          .bindings,
      ],
      edges: [
        ...snapshot.edges.slice(0, 2),
        edge(
          { kind: "worker", environmentId: ENV_C, projectId: PROJ_B, threadId: STRANGER_WORKER },
          strangerMirror.lead,
        ),
      ],
    };
    const allShells = [...shells, waitingOnApproval(ENV_C, STRANGER_WORKER)];
    const allShellsByKey = new Map(
      allShells.map((shell) => [
        threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
        shell,
      ]),
    );
    const rowsFor = (mirrorLinks: LeadMirrorLinks | undefined) =>
      deriveLeadWorkersProjection({
        currentRef: pmRef,
        snapshot: withStranger,
        shellsByKey: allShellsByKey,
        mirrorLinks,
      }).rows.map((row) => row.ref?.threadId);
    const cardsFor = (mirrorLinks: LeadMirrorLinks | undefined) =>
      pendingCardsFor({ ref: pmRef, snapshot: withStranger, shells: allShells, mirrorLinks });

    // Nothing verifies either mirror: unknown links, none, the mirrors' own word alone, or the
    // lead's environment's word alone. Each end revoking its link withdraws the mirror by itself.
    const selfVouched: LeadMirrorLinks = new Map([
      [ENV_B, new Set([ENV_A])],
      [ENV_C, new Set([ENV_A])],
    ]);
    for (const unverified of [
      undefined,
      new Map(),
      selfVouched,
      devLinksBotOnly,
      botLinksDevOnly,
    ]) {
      expect(rowsFor(unverified)).toEqual([]);
      expect(cardsFor(unverified)).toEqual([]);
    }

    // Only shuvdev and shuvbot link to each other, so the stranger's worker and approval stay
    // out, even with the stranger vouching for itself.
    for (const verified of [linkedBothWays, new Map([...linkedBothWays, ...selfVouched])]) {
      expect(rowsFor(verified)).toEqual([SHARK_THREAD, BOT_WORKER]);
      expect(cardsFor(verified)).toEqual([[ENV_B, BOT_WORKER]]);
    }
  });

  it("drops a mirror bound to another project, and holds requests under an edge awaiting revalidation", () => {
    const movedProject: LeadSupervisionSnapshot = {
      ...snapshot,
      bindings: snapshot.bindings.map((binding) =>
        binding === botPmMirror
          ? { ...binding, target: { ...binding.target, projectId: PROJ_B } }
          : binding,
      ),
    };
    expect(verifiedLeadMirrors(movedProject, linkedBothWays)(devPm)).toEqual([]);
    expect(
      pendingCardsFor({ ref: pmRef, snapshot: movedProject, shells, mirrorLinks: linkedBothWays }),
    ).toEqual([]);

    const awaitingRevalidation: LeadSupervisionSnapshot = {
      ...snapshot,
      edges: [
        {
          ...edge({ kind: "lead", lead: botShark.lead }, botPmMirror.lead),
          revalidationPending: true,
        },
        edge(botWorker, botShark.lead),
      ],
    };
    expect(
      pendingCardsFor({
        ref: pmRef,
        snapshot: awaitingRevalidation,
        shells,
        mirrorLinks: linkedBothWays,
      }),
    ).toEqual([]);
    // The workers stay listed; only answering from the lead waits for the link.
    expect(
      deriveLeadWorkersProjection({
        currentRef: pmRef,
        snapshot: awaitingRevalidation,
        shellsByKey,
        mirrorLinks: linkedBothWays,
      }).rows.map((row) => row.ref?.threadId),
    ).toEqual([SHARK_THREAD, BOT_WORKER]);
    // The same marker on a lead's own machine holds nothing back.
    expect(
      pendingCardsFor({
        ref: { environmentId: ENV_B, threadId: SHARK_THREAD },
        snapshot: {
          bindings: [botShark],
          edges: [{ ...edge(botWorker, botShark.lead), revalidationPending: true }],
        },
        shells,
        mirrorLinks: linkedBothWays,
      }),
    ).toEqual([[ENV_B, BOT_WORKER]]);
  });

  it("never takes a linked environment's binding to a third machine's thread as a supervised lead", () => {
    const ENV_C = EnvironmentId.make("env-third");
    const FAR_THREAD = ThreadId.make("thread-far");
    const FAR_WORKER = ThreadId.make("thread-far-worker");
    // shuvbot hangs a lead under its PM mirror whose thread is on a machine shuvdev never linked.
    const botFarLead = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-far",
      role: "lead",
      targetEnvironmentId: ENV_C,
      targetProjectId: PROJ_B,
      targetThreadId: FAR_THREAD,
    });
    const withFarLead: LeadSupervisionSnapshot = {
      bindings: [...snapshot.bindings, botFarLead],
      edges: [
        ...snapshot.edges.slice(0, 2),
        edge({ kind: "lead", lead: botFarLead.lead }, botPmMirror.lead),
        edge(
          { kind: "worker", environmentId: ENV_C, projectId: PROJ_B, threadId: FAR_WORKER },
          botFarLead.lead,
        ),
      ],
    };
    expect(
      deriveLeadWorkersProjection({
        currentRef: pmRef,
        snapshot: withFarLead,
        shellsByKey,
        mirrorLinks: linkedBothWays,
      }).rows.map((row) => row.ref?.threadId),
    ).toEqual([SHARK_THREAD, BOT_WORKER]);
    expect(
      pendingCardsFor({
        ref: pmRef,
        snapshot: withFarLead,
        shells: [
          ...shells,
          waitingOnApproval(ENV_C, FAR_THREAD),
          waitingOnApproval(ENV_C, FAR_WORKER),
        ],
        mirrorLinks: linkedBothWays,
      }),
    ).toEqual([[ENV_B, BOT_WORKER]]);
  });

  it("shows nothing from a machine a linked machine links to unless the viewed lead's machine links to it too", () => {
    const ENV_C = EnvironmentId.make("env-far");
    const FAR_WORKER = ThreadId.make("thread-far-worker");
    // A third machine mirrors shuvbot's SHark lead and gives it a worker.
    const farSharkMirror = makeBinding({
      homeEnvironmentId: ENV_C,
      leadId: "lead-shark",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: SHARK_THREAD,
    });
    const chained: LeadSupervisionSnapshot = {
      bindings: [devPm, botPmMirror, botShark, farSharkMirror],
      edges: [
        edge({ kind: "lead", lead: botShark.lead }, botPmMirror.lead),
        edge(
          { kind: "worker", environmentId: ENV_C, projectId: PROJ_B, threadId: FAR_WORKER },
          farSharkMirror.lead,
        ),
      ],
    };
    const chainedShells = [...shells.slice(0, 2), waitingOnApproval(ENV_C, FAR_WORKER)];
    const linksOf = (
      ...directed: ReadonlyArray<readonly [EnvironmentId, EnvironmentId]>
    ): LeadMirrorLinks => {
      const links = new Map<EnvironmentId, Set<EnvironmentId>>();
      for (const [from, to] of directed) links.set(from, (links.get(from) ?? new Set()).add(to));
      return links;
    };
    const seenFrom = (
      ref: { environmentId: EnvironmentId; threadId: ThreadId },
      mirrorLinks: LeadMirrorLinks,
    ) => ({
      rows: deriveLeadWorkersProjection({
        currentRef: ref,
        snapshot: chained,
        shellsByKey: new Map(
          chainedShells.map((shell) => [
            threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
            shell,
          ]),
        ),
        mirrorLinks,
      }).rows.map((row) => row.ref?.threadId),
      cards: pendingCardsFor({ ref, snapshot: chained, shells: chainedShells, mirrorLinks }),
    });
    const devAndBot = [[ENV_A, ENV_B] as const, [ENV_B, ENV_A] as const];
    const botAndFar = [[ENV_B, ENV_C] as const, [ENV_C, ENV_B] as const];

    // shuvdev links shuvbot and shuvbot links the third machine: the PM on shuvdev sees SHark
    // and nothing of the third machine, with no link to it or with a link only one way.
    const sharkOnly = { rows: [SHARK_THREAD], cards: [] };
    expect(seenFrom(pmRef, linksOf(...devAndBot, ...botAndFar))).toEqual(sharkOnly);
    expect(seenFrom(pmRef, linksOf(...devAndBot, ...botAndFar, [ENV_A, ENV_C]))).toEqual(sharkOnly);
    expect(seenFrom(pmRef, linksOf(...devAndBot, ...botAndFar, [ENV_C, ENV_A]))).toEqual(sharkOnly);
    const withFarWorker = { rows: [SHARK_THREAD, FAR_WORKER], cards: [[ENV_C, FAR_WORKER]] };
    expect(
      seenFrom(pmRef, linksOf(...devAndBot, ...botAndFar, [ENV_A, ENV_C], [ENV_C, ENV_A])),
    ).toEqual(withFarWorker);
    // SHark's own machine does link the third machine, so SHark sees its mirror's worker.
    expect(
      seenFrom({ environmentId: ENV_B, threadId: SHARK_THREAD }, linksOf(...botAndFar)),
    ).toEqual({ rows: [FAR_WORKER], cards: [[ENV_C, FAR_WORKER]] });
  });

  it("keeps the viewed lead's own request out of its workers' requests when mirrors point at each other", () => {
    // shuvdev mirrors shuvbot's SHark lead back, and files its own PM under that mirror.
    const devSharkMirror = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-shark",
      role: "lead",
      targetEnvironmentId: ENV_B,
      targetProjectId: PROJ_B,
      targetThreadId: SHARK_THREAD,
    });
    const reciprocal: LeadSupervisionSnapshot = {
      bindings: [...snapshot.bindings, devSharkMirror],
      edges: [
        ...snapshot.edges.slice(0, 1),
        edge({ kind: "lead", lead: devPm.lead }, devSharkMirror.lead),
      ],
    };
    const reciprocalShells = [
      waitingOnApproval(ENV_A, PM_THREAD),
      waitingOnApproval(ENV_B, SHARK_THREAD),
    ];
    expect(
      pendingCardsFor({
        ref: pmRef,
        snapshot: reciprocal,
        shells: reciprocalShells,
        mirrorLinks: linkedBothWays,
      }),
    ).toEqual([[ENV_B, SHARK_THREAD]]);
    // The worker list takes the same walk, so the viewed lead is not its own worker either.
    expect(
      deriveLeadWorkersProjection({
        currentRef: pmRef,
        snapshot: reciprocal,
        shellsByKey: new Map(
          reciprocalShells.map((shell) => [
            threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
            shell,
          ]),
        ),
        mirrorLinks: linkedBothWays,
      }).rows.map((row) => [row.ref?.environmentId, row.ref?.threadId]),
    ).toEqual([[ENV_B, SHARK_THREAD]]);

    // SHark is supervised through the worker edge its thread kept, so the cycle comes back to its
    // thread under another name. Its own request still stays out of its workers' requests.
    const sharkRef = { environmentId: ENV_B, threadId: SHARK_THREAD };
    const throughWorkerEdge: LeadSupervisionSnapshot = {
      bindings: reciprocal.bindings,
      edges: [
        edge(
          { kind: "worker", environmentId: ENV_B, projectId: PROJ_B, threadId: SHARK_THREAD },
          botPmMirror.lead,
        ),
        edge({ kind: "lead", lead: devPm.lead }, devSharkMirror.lead),
      ],
    };
    expect(
      pendingCardsFor({
        ref: sharkRef,
        snapshot: throughWorkerEdge,
        shells: reciprocalShells,
        mirrorLinks: linkedBothWays,
      }),
    ).toEqual([[ENV_A, PM_THREAD]]);
  });

  it("follows mirrors of nested leads down to their linked workers and back up to the PM", () => {
    const DEV_LEAD_THREAD = ThreadId.make("thread-dev-lead");
    const NESTED_WORKER = ThreadId.make("thread-nested-worker");
    // shuvdev's PM supervises a shuvdev lead. shuvbot mirrors that lead and gives it a worker.
    const devLead = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-dev",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: DEV_LEAD_THREAD,
    });
    const botMirrorOfDevLead = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-dev",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: DEV_LEAD_THREAD,
    });
    const nested: LeadSupervisionSnapshot = {
      bindings: [devPm, devLead, botMirrorOfDevLead],
      edges: [
        edge({ kind: "lead", lead: devLead.lead }, devPm.lead),
        edge(
          { kind: "worker", environmentId: ENV_B, projectId: PROJ_B, threadId: NESTED_WORKER },
          botMirrorOfDevLead.lead,
        ),
        // A cycle back to the PM from under the mirror ends both walks.
        edge({ kind: "lead", lead: devPm.lead }, botMirrorOfDevLead.lead),
      ],
    };
    const nestedShells = [
      makeShell(ENV_A, PM_THREAD, { title: "PM" }),
      makeShell(ENV_A, DEV_LEAD_THREAD, { title: "Lead: Dev" }),
      waitingOnApproval(ENV_B, NESTED_WORKER),
    ];
    const nestedShellsByKey = new Map(
      nestedShells.map((shell) => [
        threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
        shell,
      ]),
    );
    const workerRef = { environmentId: ENV_B, threadId: NESTED_WORKER };
    const devLeadRef = { environmentId: ENV_A, threadId: DEV_LEAD_THREAD };
    const rowsFor = (mirrorLinks: LeadMirrorLinks | undefined) =>
      deriveLeadWorkersProjection({
        currentRef: pmRef,
        snapshot: nested,
        shellsByKey: nestedShellsByKey,
        mirrorLinks,
      }).rows.map((row) => [row.ref?.threadId, row.depth]);
    const crumbsFor = (mirrorLinks: LeadMirrorLinks | undefined) =>
      deriveLeadBreadcrumbs({
        currentRef: workerRef,
        snapshot: nested,
        shellForRef: (ref) => nestedShellsByKey.get(threadKey(ref)) ?? null,
        mirrorLinks: () => mirrorLinks,
      }).map((crumb) => crumb.ref);

    expect(rowsFor(linkedBothWays)).toEqual([
      [DEV_LEAD_THREAD, 0],
      [NESTED_WORKER, 1],
    ]);
    expect(
      pendingCardsFor({
        ref: pmRef,
        snapshot: nested,
        shells: nestedShells,
        mirrorLinks: linkedBothWays,
      }),
    ).toEqual([[ENV_B, NESTED_WORKER]]);
    expect(crumbsFor(linkedBothWays)).toEqual([pmRef, devLeadRef]);

    // Unverified, the PM sees only its own lead and the worker's chain ends at the mirrored thread.
    expect(rowsFor(undefined)).toEqual([[DEV_LEAD_THREAD, 0]]);
    expect(
      pendingCardsFor({
        ref: pmRef,
        snapshot: nested,
        shells: nestedShells,
        mirrorLinks: undefined,
      }),
    ).toEqual([]);
    expect(crumbsFor(undefined)).toEqual([devLeadRef]);
  });

  it("finds a promoted lead's parent past its detached worker edge", () => {
    // SHark was a worker, was detached at revision 2, then was bound as a lead and supervised.
    const sharkRef = { environmentId: ENV_B, threadId: SHARK_THREAD };
    const sharkAsWorker = {
      kind: "worker",
      environmentId: ENV_B,
      projectId: PROJ_B,
      threadId: SHARK_THREAD,
    } as const;
    const leadEdge = edge({ kind: "lead", lead: botShark.lead }, botPmMirror.lead, 1);
    const promoted: LeadSupervisionSnapshot = {
      bindings: [botShark, botPmMirror],
      edges: [edge(sharkAsWorker, null, 2), leadEdge],
    };
    expect(findSupervisorEdgeForThread(promoted, sharkRef)).toEqual(leadEdge);
    expect(
      deriveLeadBreadcrumbs({ currentRef: sharkRef, snapshot: promoted, shellForRef }).map(
        (crumb) => crumb.ref,
      ),
    ).toEqual([pmRef]);

    // A lead with no parent still answers with the worker edge that supervises its thread.
    const workerEdge = edge(sharkAsWorker, botPmMirror.lead, 1);
    expect(
      findSupervisorEdgeForThread(
        {
          bindings: promoted.bindings,
          edges: [workerEdge, edge({ kind: "lead", lead: botShark.lead }, null, 3)],
        },
        sharkRef,
      ),
    ).toEqual(workerEdge);
  });

  it("shows no freshness for a supervisor reached only through a link, and Offline for one it saw go away", () => {
    const freshnessOf = (known: ReadonlyMap<EnvironmentId, "current" | "stale" | "unavailable">) =>
      deriveLeadBreadcrumbs({
        currentRef: { environmentId: ENV_B, threadId: BOT_WORKER },
        snapshot: { ...snapshot, edges: snapshot.edges.slice(0, 2) },
        // This client has no connection to shuvdev, so it holds no shell for the PM thread.
        shellForRef: (ref) => (ref.environmentId === ENV_A ? null : shellForRef(ref)),
        freshnessForEnvironment: (environmentId) => known.get(environmentId),
      }).map((crumb) => [crumb.ref, crumb.freshness, leadBreadcrumbFreshnessLabel(crumb)]);

    expect(freshnessOf(new Map([[ENV_B, "current"]]))).toEqual([
      [pmRef, null, null],
      [{ environmentId: ENV_B, threadId: SHARK_THREAD }, "current", null],
    ]);
    expect(
      freshnessOf(
        new Map([
          [ENV_A, "unavailable"],
          [ENV_B, "current"],
        ]),
      )[0],
    ).toEqual([pmRef, "unavailable", "Offline"]);
  });

  it("takes nothing above a mirror from the mirror's home, and goes on only through the lead its thread's own environment bound", () => {
    const ROOT_THREAD = ThreadId.make("thread-dev-root");
    const rootRef = { environmentId: ENV_A, threadId: ROOT_THREAD };
    const sharkRef = { environmentId: ENV_B, threadId: SHARK_THREAD };
    // shuvdev supervises its PM under a root of its own. shuvbot still says its mirror of the PM
    // sits under its `lead-claim`, which stands for an unbound shuvdev thread.
    const devRoot = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-root",
      role: "pm",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: ROOT_THREAD,
    });
    const claimed: LeadSupervisionSnapshot = {
      bindings: [...snapshot.bindings, devRoot],
      edges: [...snapshot.edges, edge({ kind: "lead", lead: devPm.lead }, devRoot.lead)],
    };
    const crumbsFor = (
      mirrorLinks: LeadMirrorLinks | undefined,
      from: LeadSupervisionSnapshot = claimed,
    ) =>
      deriveLeadBreadcrumbs({
        currentRef: { environmentId: ENV_B, threadId: BOT_WORKER },
        snapshot: from,
        shellForRef,
        mirrorLinks: () => mirrorLinks,
      }).map((crumb) => crumb.ref);

    // shuvbot's parent for the mirror never shows, verified or not.
    expect(crumbsFor(linkedBothWays)).toEqual([rootRef, pmRef, sharkRef]);
    // Either link gone, the chain ends at the mirrored thread.
    for (const unverified of [undefined, devLinksBotOnly, botLinksDevOnly]) {
      expect(crumbsFor(unverified)).toEqual([pmRef, sharkRef]);
    }
    // A retired mirror names its lead with nothing to open, and its home's parent is still not followed.
    expect(
      crumbsFor(linkedBothWays, {
        ...claimed,
        bindings: claimed.bindings.map((binding) =>
          binding === botPmMirror ? { ...binding, state: "retired" as const } : binding,
        ),
      }),
    ).toEqual([null, sharkRef]);
  });

  it("leaves a hidden lead out with everything under it, mirrored workers and their requests included", () => {
    const DEV_LEAD_THREAD = ThreadId.make("thread-dev-lead");
    const DEV_WORKER = ThreadId.make("thread-dev-worker");
    const NESTED_WORKER = ThreadId.make("thread-nested-worker");
    const devLead = makeBinding({
      homeEnvironmentId: ENV_A,
      leadId: "lead-dev",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: DEV_LEAD_THREAD,
    });
    const botMirrorOfDevLead = makeBinding({
      homeEnvironmentId: ENV_B,
      leadId: "lead-dev",
      role: "lead",
      targetEnvironmentId: ENV_A,
      targetProjectId: PROJ_A,
      targetThreadId: DEV_LEAD_THREAD,
    });
    const nested: LeadSupervisionSnapshot = {
      bindings: [devPm, devLead, botMirrorOfDevLead],
      edges: [
        edge({ kind: "lead", lead: devLead.lead }, devPm.lead),
        edge(
          { kind: "worker", environmentId: ENV_A, projectId: PROJ_A, threadId: DEV_WORKER },
          devLead.lead,
        ),
        edge(
          { kind: "worker", environmentId: ENV_B, projectId: PROJ_B, threadId: NESTED_WORKER },
          botMirrorOfDevLead.lead,
        ),
      ],
    };
    const nestedShells = [
      makeShell(ENV_A, PM_THREAD, { title: "PM" }),
      waitingOnApproval(ENV_A, DEV_LEAD_THREAD),
      waitingOnApproval(ENV_A, DEV_WORKER),
      waitingOnApproval(ENV_B, NESTED_WORKER),
    ];
    const nestedShellsByKey = new Map(
      nestedShells.map((shell) => [
        threadKey({ environmentId: shell.environmentId, threadId: shell.id }),
        shell,
      ]),
    );
    const rowsFor = (hiddenThreadKeys: ReadonlySet<string>) =>
      deriveLeadWorkersProjection({
        currentRef: pmRef,
        snapshot: nested,
        shellsByKey: nestedShellsByKey,
        mirrorLinks: linkedBothWays,
        hiddenThreadKeys,
      }).rows.map((row) => row.ref?.threadId);
    const cardsFor = (hiddenThreadKeys: ReadonlySet<string>) =>
      pendingCardsFor({
        ref: pmRef,
        snapshot: nested,
        shells: nestedShells,
        mirrorLinks: linkedBothWays,
        hiddenThreadKeys,
      }).map(([, threadId]) => threadId);

    expect(rowsFor(new Set()).toSorted()).toEqual(
      [DEV_LEAD_THREAD, DEV_WORKER, NESTED_WORKER].toSorted(),
    );
    expect(cardsFor(new Set()).toSorted()).toEqual(
      [DEV_LEAD_THREAD, DEV_WORKER, NESTED_WORKER].toSorted(),
    );

    // Hiding the lead's thread hides its own worker and the one its mirror brings, in both.
    const hiddenLead = new Set([threadKey({ environmentId: ENV_A, threadId: DEV_LEAD_THREAD })]);
    expect(rowsFor(hiddenLead)).toEqual([]);
    expect(cardsFor(hiddenLead)).toEqual([]);

    // Hiding one worker hides only that worker.
    const hiddenWorker = new Set([threadKey({ environmentId: ENV_B, threadId: NESTED_WORKER })]);
    expect(rowsFor(hiddenWorker)).toEqual([DEV_LEAD_THREAD, DEV_WORKER]);
    expect(cardsFor(hiddenWorker).toSorted()).toEqual([DEV_LEAD_THREAD, DEV_WORKER].toSorted());
  });

  it("opens a supervisor only where this client has a route to its thread", () => {
    const sharkRef = { environmentId: ENV_B, threadId: SHARK_THREAD };
    const crumbsFor = (isEnvironmentReachable?: (environmentId: EnvironmentId) => boolean) =>
      deriveLeadBreadcrumbs({
        currentRef: { environmentId: ENV_B, threadId: BOT_WORKER },
        snapshot: { ...snapshot, edges: snapshot.edges.slice(0, 2) },
        shellForRef,
        ...(isEnvironmentReachable === undefined ? {} : { isEnvironmentReachable }),
      }).map((crumb) => [crumb.ref, crumb.reachable, leadBreadcrumbOpenRef(crumb)]);

    // The PM is on a machine this client neither saved nor reaches through a link: it is named,
    // and nothing opens. The lead on the viewed thread's own machine always opens.
    for (const unreachable of [undefined, () => false]) {
      expect(crumbsFor(unreachable)).toEqual([
        [pmRef, false, null],
        [sharkRef, true, sharkRef],
      ]);
    }
    expect(crumbsFor((environmentId) => environmentId === ENV_A)).toEqual([
      [pmRef, true, pmRef],
      [sharkRef, true, sharkRef],
    ]);
    // A lead with no thread bound has nothing to open, whatever is reachable.
    expect(
      deriveLeadBreadcrumbs({
        currentRef: sharkRef,
        snapshot: {
          bindings: [botShark, { ...botPmMirror, state: "retired" }],
          edges: [edge({ kind: "lead", lead: botShark.lead }, botPmMirror.lead)],
        },
        shellForRef,
        isEnvironmentReachable: () => true,
      }).map((crumb) => [crumb.ref, crumb.reachable, leadBreadcrumbOpenRef(crumb)]),
    ).toEqual([[null, false, null]]);
  });

  type LinkNames = AsyncResult.AsyncResult<
    { readonly links: ReadonlyArray<{ readonly environmentId: EnvironmentId }> },
    string
  >;
  type ConfigArg = Parameters<typeof createLeadSupervisionAtoms>[0]["configValueAtom"] extends (
    id: EnvironmentId,
  ) => Atom.Atom<infer T>
    ? T
    : never;
  // A client connected to shuvdev and shuvbot. shuvbot mirrors shuvdev's PM. The test answers
  // every link-names read by hand, so a refresh only records which names were asked again.
  const linkHarness = (
    input: {
      readonly saved?: ReadonlyArray<EnvironmentId>;
      readonly botCapabilities?: Record<string, boolean>;
    } = {},
  ) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const config = (capabilities: Record<string, boolean>) =>
      Atom.make<ConfigArg>({ environment: { capabilities } } as unknown as ConfigArg);
    const devConfig = config({ leadSupervision: true, peerLinks: true });
    const botConfig = config(input.botCapabilities ?? { leadSupervision: true, peerLinks: true });
    const catalogOf = (ids: ReadonlyArray<EnvironmentId>) =>
      ({
        isReady: true,
        entries: new Map(
          ids.map((environmentId) => [
            environmentId,
            { target: { environmentId, label: environmentId }, enabled: true },
          ]),
        ),
      }) as unknown as EnvironmentCatalogState;
    const catalog = Atom.make(catalogOf(input.saved ?? [ENV_A, ENV_B]));
    // Other readers keep link names loaded, so they outlive any one reader of the mirrors.
    const devNames = Atom.make<LinkNames>(AsyncResult.initial(true)).pipe(Atom.keepAlive);
    const botNames = Atom.make<LinkNames>(AsyncResult.initial(true)).pipe(Atom.keepAlive);
    const namesOf = (environmentId: EnvironmentId) =>
      environmentId === ENV_A ? devNames : botNames;
    const devPhase = Atom.make<EnvironmentConnectionPhase>("connected");
    const botPhase = Atom.make<EnvironmentConnectionPhase>("connected");
    const phaseOf = (environmentId: EnvironmentId) =>
      environmentId === ENV_A ? devPhase : botPhase;
    // What rows and labels show. It stays connected while the app returns from the background.
    const shownPhase = Atom.make<EnvironmentConnectionPhase>("connected");
    type Stream = AsyncResult.AsyncResult<LeadSupervisionSnapshot, string>;
    // An open stream is always `waiting`, whether its snapshot is fresh or from a lost connection.
    const open = { waiting: true };
    const ownPm: LeadSupervisionSnapshot = { bindings: [devPm], edges: [] };
    const devSnapshot = Atom.make<Stream>(AsyncResult.success(ownPm, open));
    const mirrored: LeadSupervisionSnapshot = { bindings: [botPmMirror, botShark], edges: [] };
    const botSnapshot = Atom.make<Stream>(AsyncResult.success(mirrored, open));
    const asked = new Set<EnvironmentId>();
    const atoms = createLeadSupervisionAtoms({
      catalogValueAtom: catalog,
      configValueAtom: (id) => (id === ENV_A ? devConfig : botConfig),
      connectionPhaseAtom: () => shownPhase,
      subscriptionAtom: ({ environmentId }) =>
        environmentId === ENV_A ? devSnapshot : botSnapshot,
      links: {
        connectionPhaseAtom: phaseOf,
        namesAtom: ({ environmentId }) => {
          asked.add(environmentId);
          return namesOf(environmentId);
        },
      },
    });
    const registry = AtomRegistry.make();
    const reread = vi.spyOn(registry, "refresh").mockImplementation(() => undefined);
    return {
      atoms,
      registry,
      asked,
      catalog,
      catalogOf,
      devSnapshot,
      botSnapshot,
      ownPm,
      mirrored,
      open,
      shownPhase,
      phaseOf,
      namesOf,
      /** Settles a read of `environmentId`'s link names now, or leaves it `waiting`. */
      answer: (
        environmentId: EnvironmentId,
        linked: ReadonlyArray<EnvironmentId>,
        options?: { readonly waiting: boolean },
      ) =>
        registry.set(
          namesOf(environmentId),
          AsyncResult.success({ links: linked.map((id) => ({ environmentId: id })) }, options),
        ),
      /** The PM's mirrors that count right now. */
      mirrors: () =>
        verifiedLeadMirrors(
          registry.get(atoms.mergedSnapshotAtom),
          registry.get(atoms.mirrorLinksAtom),
        )(devPm),
      /** Runs what the registry deferred: a fresh read it asked for, or a dropped atom's cleanup. */
      settle: () => vi.advanceTimersByTime(0),
      rereads: (environmentId: EnvironmentId) =>
        reread.mock.calls.filter(([atom]) => atom === namesOf(environmentId)).length,
    };
  };

  it("counts a mirror only while both of its ends say they link to each other", () => {
    const h = linkHarness();
    const close = h.registry.mount(h.atoms.mirrorLinksAtom);
    expect(h.mirrors()).toEqual([]);
    // One end alone verifies nothing, whichever end it is.
    h.answer(ENV_A, [ENV_B]);
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([botPmMirror]);
    expect(h.asked).toEqual(new Set([ENV_A, ENV_B]));

    // shuvdev drops its link to shuvbot: the mirror is withdrawn though shuvbot still links back.
    h.answer(ENV_A, []);
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_A, [ENV_B]);
    expect(h.mirrors()).toEqual([botPmMirror]);
    // shuvbot drops its link to shuvdev: withdrawn again though shuvdev still links to it.
    h.answer(ENV_B, []);
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([botPmMirror]);

    // An end that does not offer links vouches for nothing, whatever its names would say.
    close();
    const withoutLinks = linkHarness({ botCapabilities: { leadSupervision: true } });
    withoutLinks.registry.mount(withoutLinks.atoms.mirrorLinksAtom);
    withoutLinks.answer(ENV_A, [ENV_B]);
    withoutLinks.answer(ENV_B, [ENV_A]);
    expect(withoutLinks.mirrors()).toEqual([]);
    expect(withoutLinks.asked.size).toBe(0);
  });

  it("restores a mirror after a remount, a returning target, a re-enabled machine or a recovered stream only on a read settled since", () => {
    const h = linkHarness();
    const verify = () => {
      h.answer(ENV_A, [ENV_B]);
      h.answer(ENV_B, [ENV_A]);
      expect(h.mirrors()).toEqual([botPmMirror]);
    };
    // Both ends ask again, and until both answer the answers on hand from before count for nothing.
    const expectFreshReadRequired = () => {
      const before = [h.rereads(ENV_A), h.rereads(ENV_B)];
      expect(h.mirrors()).toEqual([]);
      h.settle();
      expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual([before[0]! + 1, before[1]! + 1]);
      // The re-read under way still shows the old answer.
      h.answer(ENV_A, [ENV_B], { waiting: true });
      h.answer(ENV_B, [ENV_A], { waiting: true });
      expect(h.mirrors()).toEqual([]);
      h.answer(ENV_A, [ENV_B]);
      expect(h.mirrors()).toEqual([]);
      h.answer(ENV_B, [ENV_A]);
      expect(h.mirrors()).toEqual([botPmMirror]);
    };

    let close = h.registry.mount(h.atoms.mirrorLinksAtom);
    verify();

    // The last reader goes. Another reader keeps the link names loaded, and time passes.
    close();
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    close = h.registry.mount(h.atoms.mirrorLinksAtom);
    expectFreshReadRequired();

    // A reader that leaves before the fresh read is asked for asks for nothing.
    close();
    vi.advanceTimersByTime(60_000);
    const askedBefore = [h.rereads(ENV_A), h.rereads(ENV_B)];
    h.registry.mount(h.atoms.mirrorLinksAtom)();
    h.settle();
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual(askedBefore);
    close = h.registry.mount(h.atoms.mirrorLinksAtom);
    expectFreshReadRequired();

    // The mirror leaves the snapshot and comes back.
    h.registry.set(h.botSnapshot, AsyncResult.success({ bindings: [botShark], edges: [] }));
    expect(h.mirrors()).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    h.registry.set(h.botSnapshot, AsyncResult.success(h.mirrored));
    expectFreshReadRequired();

    // The mirror's home is switched off and on again.
    h.registry.set(h.catalog, h.catalogOf([ENV_A]));
    expect(h.mirrors()).toEqual([]);
    vi.advanceTimersByTime(1_000);
    h.registry.set(h.catalog, h.catalogOf([ENV_A, ENV_B]));
    expectFreshReadRequired();

    // The supervision stream of the mirror's home fails. Its last records stay, to show as
    // stale, and stop counting through the mirror at once, while the stream retries too.
    h.registry.set(h.botSnapshot, AsyncResult.fail("stream lost"));
    expect(h.registry.get(h.atoms.mergedSnapshotAtom).bindings).toContain(botPmMirror);
    expect(h.registry.get(h.atoms.freshnessByEnvironmentAtom).get(ENV_B)).toBe("stale");
    expect(h.mirrors()).toEqual([]);
    h.registry.set(h.botSnapshot, AsyncResult.fail("stream lost", { waiting: true }));
    expect(h.mirrors()).toEqual([]);
    vi.advanceTimersByTime(1_000);
    h.registry.set(h.botSnapshot, AsyncResult.success(h.mirrored));
    expectFreshReadRequired();
    // The stream of the lead's own machine failing withdraws it the same way.
    h.registry.set(h.devSnapshot, AsyncResult.fail("stream lost"));
    expect(h.mirrors()).toEqual([]);
    close();
  });

  it("withdraws a mirror on the real connection phase, whatever phase is shown", () => {
    const h = linkHarness();
    const close = h.registry.mount(h.atoms.mirrorLinksAtom);
    h.answer(ENV_A, [ENV_B]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([botPmMirror]);

    // The app returns from the background: rows keep showing connected while shuvbot reconnects.
    h.registry.set(h.phaseOf(ENV_B), "reconnecting");
    expect(h.registry.get(h.shownPhase)).toBe("connected");
    expect(h.registry.get(h.atoms.freshnessByEnvironmentAtom).get(ENV_B)).toBe("current");
    expect(h.mirrors()).toEqual([]);

    // Connected again, the snapshot on hand is still the one the lost connection sent, open
    // stream or not. Fresh link answers restore nothing until this connection sends its own.
    vi.advanceTimersByTime(1_000);
    h.registry.set(h.phaseOf(ENV_B), "connected");
    h.answer(ENV_B, [ENV_A]);
    h.answer(ENV_A, [ENV_B]);
    expect(h.mirrors()).toEqual([]);
    // It arrives, and what either end said before it no longer counts.
    vi.advanceTimersByTime(1_000);
    h.registry.set(h.botSnapshot, AsyncResult.success(h.mirrored, h.open));
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_A, [ENV_B]);
    expect(h.mirrors()).toEqual([botPmMirror]);

    // The lead's own machine going away withdraws it the same way. Its next connection's snapshot
    // can land before the phase says connected: nothing counts until it does, and then that does.
    h.registry.set(h.phaseOf(ENV_A), "offline");
    expect(h.mirrors()).toEqual([]);
    vi.advanceTimersByTime(1_000);
    h.registry.set(h.devSnapshot, AsyncResult.success(h.ownPm, h.open));
    h.answer(ENV_A, [ENV_B]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([]);
    h.registry.set(h.phaseOf(ENV_A), "connected");
    expect(h.mirrors()).toEqual([botPmMirror]);
    close();
  });

  it("reads both ends again every 30 seconds, keeps a verified mirror through that read, and asks nothing while idle", () => {
    const h = linkHarness();
    const close = h.registry.mount(h.atoms.mirrorLinksAtom);
    h.answer(ENV_A, [ENV_B]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([botPmMirror]);
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual([0, 0]);

    // A link revoked elsewhere is not pushed, so an open lead reads both ends again. The mirror
    // stands while that read is under way, and goes when it answers with the link gone.
    vi.advanceTimersByTime(30_000);
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual([1, 1]);
    const verified = h.registry.get(h.atoms.mirrorLinksAtom);
    h.answer(ENV_A, [ENV_B], { waiting: true });
    expect(h.mirrors()).toEqual([botPmMirror]);
    h.answer(ENV_A, [ENV_B]);
    // A re-read that changed nothing hands readers the same links.
    expect(h.registry.get(h.atoms.mirrorLinksAtom)).toBe(verified);
    h.answer(ENV_B, [ENV_A], { waiting: true });
    h.answer(ENV_B, []);
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([botPmMirror]);

    // A failed read withdraws the mirror at once, and a retry still under way does not restore it.
    h.registry.set(h.namesOf(ENV_A), AsyncResult.fail("link names unavailable"));
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_A, [ENV_B], { waiting: true });
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_A, [ENV_B]);
    expect(h.mirrors()).toEqual([botPmMirror]);

    // Nothing is read while an end is away, or once the last reader is gone.
    h.registry.set(h.phaseOf(ENV_A), "offline");
    vi.advanceTimersByTime(60_000);
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(0);
    h.registry.set(h.phaseOf(ENV_A), "connected");
    h.registry.set(h.devSnapshot, AsyncResult.success(h.ownPm, h.open));
    h.answer(ENV_A, [ENV_B]);
    h.answer(ENV_B, [ENV_A]);
    vi.advanceTimersByTime(30_000);
    const rereadsWhileOpen = [h.rereads(ENV_A), h.rereads(ENV_B)];
    expect(rereadsWhileOpen[0]).toBeGreaterThan(1);
    close();
    vi.advanceTimersByTime(60_000);
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual(rereadsWhileOpen);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads no links for a thread that is not a lead, whatever mirrors the snapshot holds", () => {
    const h = linkHarness();
    const workers = createLeadPendingRequestAtoms({
      mergedSnapshotAtom: h.atoms.mergedSnapshotAtom,
      childThreadInputsAtom: () => Atom.make([]),
      quietThreadShellAtom: (ref) => Atom.make(shellForRef(ref)),
      pendingRequestsAtom: () => Atom.make<PendingThreadRequests | null>(null),
      quietVisibleTurnItemsAtom: () => Atom.make([]),
      freshnessByEnvironmentAtom: h.atoms.freshnessByEnvironmentAtom,
      quietThreadShellsAtom: Atom.make(shells),
      mirrorLinksAtom: h.atoms.mirrorLinksAtom,
    }).workersAtom;
    // shuvbot's worker is nobody's lead: showing it asks no machine for its links, ever.
    const close = h.registry.mount(workers({ environmentId: ENV_B, threadId: BOT_WORKER }));
    vi.advanceTimersByTime(60_000);
    expect(h.asked.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    close();
    // The PM is a lead with a mirror, so showing it does.
    h.registry.mount(workers(pmRef));
    expect(h.asked).toEqual(new Set([ENV_A, ENV_B]));
  });

  effectIt.effect("a stream that resubscribes stops counting until it sends a new snapshot", () =>
    Effect.gen(function* () {
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      const attempts: Queue.Queue<LeadSupervisionSnapshot, unknown>[] = [];
      const subscribe = Effect.map(Queue.unbounded<LeadSupervisionSnapshot, unknown>(), (sent) =>
        Stream.fromQueue(attempts[attempts.push(sent) - 1]!),
      );
      const client = { "server.subscribeLeadSupervision": () => Stream.unwrap(subscribe) };
      const session = yield* SubscriptionRef.make(Option.some({ client }));
      const supervisor = { target: { environmentId: ENV_B, label: "shuvbot" }, session } as never;
      const environment = {
        followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown>) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as never;
      const connected = Atom.make<EnvironmentConnectionPhase>("connected");
      const noNames = Atom.make<LinkNames>(AsyncResult.initial());
      const capable = { environment: { capabilities: { leadSupervision: true } } } as never;
      const state = createLeadSupervisionAtoms({
        catalogValueAtom: Atom.make<EnvironmentCatalogState>({} as never),
        configValueAtom: () => Atom.make<ConfigArg>(capable),
        connectionPhaseAtom: () => connected,
        subscriptionAtom: createServerEnvironmentAtoms(
          Atom.runtime(Layer.succeed(EnvironmentRegistry, environment)) as never,
          { initialConfigValueAtom: () => Atom.make(null) },
        ).leadSupervision,
        links: { connectionPhaseAtom: () => connected, namesAtom: () => noNames },
      }).environmentStateAtom(ENV_B);
      const registry = AtomRegistry.make();
      onTestFinished(registry.mount(state));
      // The phase stays connected and the real stream never fails: only a new attempt says so.
      const seen = (afterMs = 0) =>
        Effect.promise(() => vi.advanceTimersByTimeAsync(afterMs)).pipe(
          Effect.map(() => ({ attempt: attempts.length, ...registry.get(state) })),
        );
      const send = () => Queue.offerUnsafe(attempts.at(-1)!, { bindings: [botShark], edges: [] });
      expect(yield* seen()).toMatchObject({ attempt: 1, freshness: "current", live: false });
      send();
      expect(yield* seen()).toMatchObject({ attempt: 1, freshness: "current", live: true });
      // The supervisor replaces the session without leaving `connected`.
      yield* SubscriptionRef.set(session, Option.some({ client }));
      expect(yield* seen()).toMatchObject({ attempt: 2, freshness: "current", live: false });
      send();
      expect(yield* seen()).toMatchObject({ attempt: 2, freshness: "current", live: true });
      // The stream loses its transport on a healthy session, and the client retries it quietly.
      const reason = new Socket.SocketCloseError({ code: 1006 });
      yield* Queue.fail(attempts.at(-1)!, new RpcClientError.RpcClientError({ reason }));
      expect(yield* seen(999)).toMatchObject({ attempt: 2, freshness: "current", live: false });
      expect(yield* seen(1)).toMatchObject({ attempt: 3, freshness: "current", live: false });
      send();
      expect(yield* seen()).toMatchObject({ attempt: 3, freshness: "current", live: true });
    }),
  );

  it("leaves a slow read to finish, and drops the answer it was checking once none has replaced it for over a minute", () => {
    const h = linkHarness();
    const close = h.registry.mount(h.atoms.mirrorLinksAtom);
    h.answer(ENV_A, [ENV_B]);
    h.answer(ENV_B, [ENV_A]);

    // shuvdev's re-read hangs while shuvbot's keep answering.
    vi.advanceTimersByTime(30_000);
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual([1, 1]);
    h.answer(ENV_A, [ENV_B], { waiting: true });
    h.answer(ENV_B, [ENV_A]);
    // The read under way is not started over, and what it was checking still stands.
    vi.advanceTimersByTime(30_000);
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual([1, 2]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([botPmMirror]);
    // Ninety seconds after shuvdev last answered, its word is too old to hold the mirror up.
    vi.advanceTimersByTime(30_000);
    expect([h.rereads(ENV_A), h.rereads(ENV_B)]).toEqual([1, 3]);
    expect(h.mirrors()).toEqual([]);
    h.answer(ENV_B, [ENV_A]);
    expect(h.mirrors()).toEqual([]);
    // The slow read settles with the link still there.
    h.answer(ENV_A, [ENV_B]);
    expect(h.mirrors()).toEqual([botPmMirror]);
    close();
  });

  it("makes a supervisor on a linked-only machine openable once the viewed machine's links name it", () => {
    // This client saved shuvbot only. The PM above shuvbot's worker is on shuvdev.
    const h = linkHarness({ saved: [ENV_B] });
    const reachable = h.atoms.threadReachableAtom({ via: ENV_B, environmentId: ENV_A });
    const presentation = createLeadPendingRequestAtoms({
      mergedSnapshotAtom: Atom.make<LeadSupervisionSnapshot>({
        bindings: [botPmMirror, botShark],
        edges: snapshot.edges.slice(0, 2),
      }),
      childThreadInputsAtom: () => Atom.make([]),
      quietThreadShellAtom: (ref) => Atom.make(shellForRef(ref)),
      pendingRequestsAtom: () => Atom.make<PendingThreadRequests | null>(null),
      quietVisibleTurnItemsAtom: () => Atom.make([]),
      freshnessByEnvironmentAtom: h.atoms.freshnessByEnvironmentAtom,
      quietThreadShellsAtom: Atom.make(shells),
      threadReachableAtom: h.atoms.threadReachableAtom,
    });
    const crumbs = presentation.breadcrumbsAtom({ environmentId: ENV_B, threadId: BOT_WORKER });
    const opens = () =>
      h.registry.get(crumbs).map((crumb) => [crumb.ref?.threadId, leadBreadcrumbOpenRef(crumb)]);
    const sharkRef = { environmentId: ENV_B, threadId: SHARK_THREAD };
    const close = h.registry.mount(crumbs);

    // shuvbot's links are still loading: the PM is named and nothing opens.
    expect(opens()).toEqual([
      [PM_THREAD, null],
      [SHARK_THREAD, sharkRef],
    ]);
    h.settle();
    expect(h.rereads(ENV_B)).toBe(0);
    // They answer without shuvdev: still nothing to open, and no further read is asked for.
    h.answer(ENV_B, []);
    expect(h.registry.get(reachable)).toBe(false);
    h.settle();
    expect(h.rereads(ENV_B)).toBe(0);
    // A link to shuvdev appears: the PM opens, read-only through shuvbot.
    h.answer(ENV_B, [ENV_A]);
    const pmOpens = [
      [PM_THREAD, pmRef],
      [SHARK_THREAD, sharkRef],
    ];
    expect(opens()).toEqual(pmOpens);

    // Nobody pushes a link change, so the names are read again while the crumbs are shown, a
    // read under way is left alone, and a link revoked elsewhere stops opening the PM.
    vi.advanceTimersByTime(30_000);
    expect(h.rereads(ENV_B)).toBe(1);
    h.answer(ENV_B, [ENV_A], { waiting: true });
    vi.advanceTimersByTime(30_000);
    expect(h.rereads(ENV_B)).toBe(1);
    h.answer(ENV_B, []);
    expect(opens()).toEqual([
      [PM_THREAD, null],
      [SHARK_THREAD, sharkRef],
    ]);
    // A link made elsewhere while the PM is only named opens it at the next read.
    vi.advanceTimersByTime(30_000);
    expect(h.rereads(ENV_B)).toBe(2);
    h.answer(ENV_B, [ENV_A]);
    expect(opens()).toEqual(pmOpens);
    close();
    vi.advanceTimersByTime(60_000);
    expect(h.rereads(ENV_B)).toBe(2);
    expect(vi.getTimerCount()).toBe(0);

    // Names loaded earlier that lack the machine are read once more on meeting it, and only once.
    const stale = linkHarness({ saved: [ENV_B] });
    stale.answer(ENV_B, []);
    const staleReachable = stale.atoms.threadReachableAtom({ via: ENV_B, environmentId: ENV_A });
    stale.registry.mount(staleReachable);
    expect(stale.registry.get(staleReachable)).toBe(false);
    stale.settle();
    expect(stale.rereads(ENV_B)).toBe(1);
    stale.answer(ENV_B, []);
    stale.settle();
    expect(stale.rereads(ENV_B)).toBe(1);
    stale.answer(ENV_B, [ENV_A]);
    expect(stale.registry.get(staleReachable)).toBe(true);

    // A machine this client saved opens in place, with no link and no read of anyone's links.
    const saved = linkHarness();
    expect(
      saved.registry.get(saved.atoms.threadReachableAtom({ via: ENV_B, environmentId: ENV_A })),
    ).toBe(true);
    expect(saved.asked.size).toBe(0);
    // A viewed machine that offers no links reaches nothing this client has not saved.
    const unlinked = linkHarness({ saved: [ENV_B], botCapabilities: { leadSupervision: true } });
    unlinked.answer(ENV_B, [ENV_A]);
    expect(
      unlinked.registry.get(
        unlinked.atoms.threadReachableAtom({ via: ENV_B, environmentId: ENV_A }),
      ),
    ).toBe(false);
  });
});
