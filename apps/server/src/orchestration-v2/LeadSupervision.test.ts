import { ServerActivation } from "../serverActivation.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type LeadBindCommand,
  LeadId,
  SYSTEM_ORCHESTRATOR_LEAD_ID,
  type LeadRef,
  type LeadRole,
  type LeadTargetInspectResult,
  type SupervisedSubject,
  type SupervisionReparentCommand,
  leadRefKey,
  supervisedSubjectKey,
} from "@t3tools/contracts/leadSupervision";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const HOME_ENV = EnvironmentId.make("env:home-dev");
const REMOTE_ENV = EnvironmentId.make("env:remote-bot");
const PROJECT_A = ProjectId.make("project:alpha");
const PROJECT_B = ProjectId.make("project:beta");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");

const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: (input) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId: modelSelection.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          backgroundTasksEndWithProcess: true,
        }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
    ),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(HOME_ENV),
  });
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  );
  const layerHarness = ProviderReplayHarness.layerWithRegistry(
    { name: "lead-supervision" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerBase = Layer.mergeAll(layerDatabase, layerIdentity, layerProjection, layerHarness);
  return LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
};

const createThread = (
  threadId: ThreadId,
  options?: {
    readonly projectId?: ProjectId;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly linkOrigin?: OrchestrationV2LinkOrigin;
  },
) =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    yield* engine.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd:create:${threadId}`),
      threadId,
      projectId: options?.projectId ?? PROJECT_A,
      title: `Thread ${threadId}`,
      modelSelection,
      runtimeMode: options?.runtimeMode ?? "full-access",
      interactionMode: options?.interactionMode ?? "default",
      branch: null,
      worktreePath: null,
      ...(options?.linkOrigin ? { linkOrigin: options.linkOrigin } : {}),
    });
  });

const leadRef = (id: string, env: EnvironmentId = HOME_ENV): LeadRef => ({
  homeEnvironmentId: env,
  leadId: LeadId.make(id),
});

const workerSubject = (
  threadId: ThreadId,
  projectId: ProjectId = PROJECT_A,
  environmentId: EnvironmentId = HOME_ENV,
): SupervisedSubject => ({
  kind: "worker",
  environmentId,
  projectId,
  threadId,
});

const bindCmd = (
  commandId: string,
  lead: LeadRef,
  role: LeadRole,
  threadId: ThreadId,
  opts?: {
    readonly expectedGeneration?: number | null;
    readonly expectedThread?: ThreadId | null;
    readonly projectId?: ProjectId;
  },
): LeadBindCommand => ({
  type: "lead.bind",
  commandId: CommandId.make(commandId),
  lead,
  role,
  expectedGeneration:
    opts?.expectedGeneration == null ? null : NonNegativeInt.make(opts.expectedGeneration),
  expectedThread:
    opts?.expectedThread == null
      ? null
      : { environmentId: HOME_ENV, threadId: opts.expectedThread },
  target: { environmentId: HOME_ENV, projectId: opts?.projectId ?? PROJECT_A, threadId },
});

const reparentCmd = (
  commandId: string,
  child: SupervisedSubject,
  expectedParent: LeadRef | null,
  expectedRevision: number,
  parent: LeadRef | null,
): SupervisionReparentCommand => ({
  type: "supervision.reparent",
  commandId: CommandId.make(commandId),
  child,
  expectedParent,
  expectedRevision: NonNegativeInt.make(expectedRevision),
  parent,
});

describe("LeadSupervision", () => {
  it.effect(
    "spawn registration reports supervision synchronously and respects caller modes, link and detach",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const callerId = ThreadId.make("caller");
        const lead = leadRef("launcher");
        const linkOrigin = { sessionId: "link", label: "Link" };
        const modes = { runtimeMode: "auto", interactionMode: "plan", linkOrigin } as const;
        yield* createThread(callerId, modes);
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              bindCmd("reserved", leadRef(SYSTEM_ORCHESTRATOR_LEAD_ID), "pm", callerId),
            ),
          )).reason,
        ).toBe("invalid_role");
        yield* supervision.dispatch(bindCmd("bind", lead, "lead", callerId));
        const register = (threadId: ThreadId) =>
          supervision.ensureSpawnedWorkerSupervised({
            callerId,
            worker: { environmentId: HOME_ENV, threadId, projectId: PROJECT_A },
          });
        for (const [id, options] of [
          ["higher", { ...modes, runtimeMode: "full-access" }],
          ["writer", { ...modes, interactionMode: "default" }],
          ["other-link", { ...modes, linkOrigin: { ...linkOrigin, sessionId: "another" } }],
        ] as const) {
          yield* createThread(ThreadId.make(id), options);
          expect(yield* register(ThreadId.make(id))).toBe(false);
        }
        const allowed = ThreadId.make("allowed");
        yield* createThread(allowed, modes);
        expect(yield* register(allowed)).toBe(true);
        expect(yield* register(allowed)).toBe(true);
        expect((yield* supervision.snapshot()).edges).toMatchObject([
          {
            child: workerSubject(allowed),
            parent: lead,
            ownership: "spawned",
            revision: 1,
          },
        ]);
        yield* supervision.dispatch(reparentCmd("detach", workerSubject(allowed), lead, 1, null));
        expect(yield* register(allowed)).toBe(false);
        expect((yield* supervision.snapshot()).edges).toMatchObject([
          { child: workerSubject(allowed), parent: null, ownership: "spawned", revision: 2 },
        ]);
      }).pipe(Effect.provide(makeTestLayer())),
  );
  it.effect(
    "supports PM -> Lead -> Lead -> Worker nesting, keeps execution lineage untouched, and rejects cycles and invalid roles",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const pmThread = ThreadId.make("thread:pm");
        const leadAThread = ThreadId.make("thread:lead-a");
        const leadBThread = ThreadId.make("thread:lead-b");
        const workerThread = ThreadId.make("thread:worker-1");
        const leadCThread = ThreadId.make("thread:lead-c");
        const leadDThread = ThreadId.make("thread:lead-d");
        yield* createThread(pmThread);
        yield* createThread(leadAThread);
        yield* createThread(leadBThread);
        yield* createThread(workerThread, { projectId: PROJECT_B });
        yield* createThread(leadCThread);
        yield* createThread(leadDThread);
        const workerBefore = yield* projections.getThread(workerThread);

        const pm = leadRef("pm:root");
        const leadA = leadRef("lead:a");
        const leadB = leadRef("lead:b");
        const leadC = leadRef("lead:c");
        const leadD = leadRef("lead:d");
        const worker = workerSubject(workerThread, PROJECT_B);

        const boundPm = yield* supervision.dispatch(bindCmd("cmd:bind-pm", pm, "pm", pmThread));
        expect(boundPm.replayed).toBe(false);
        expect(boundPm.binding?.generation).toBe(1);
        yield* supervision.dispatch(bindCmd("cmd:bind-a", leadA, "lead", leadAThread));
        yield* supervision.dispatch(bindCmd("cmd:bind-b", leadB, "lead", leadBThread));
        yield* supervision.dispatch(bindCmd("cmd:bind-c", leadC, "lead", leadCThread));
        yield* supervision.dispatch(bindCmd("cmd:bind-d", leadD, "lead", leadDThread));

        // Idempotent receipt replay and divergent payload conflict.
        const replay = yield* supervision.dispatch(
          bindCmd("cmd:bind-a", leadA, "lead", leadAThread),
        );
        expect(replay.replayed).toBe(true);
        const conflict = yield* Effect.flip(
          supervision.dispatch(bindCmd("cmd:bind-a", leadA, "lead", leadBThread)),
        );
        expect(conflict.reason).toBe("request_conflict");

        // Build PM -> Lead A -> Lead B -> Worker.
        yield* supervision.dispatch(
          reparentCmd("cmd:pm-a", { kind: "lead", lead: leadA }, null, 0, pm),
        );
        yield* supervision.dispatch(
          reparentCmd("cmd:a-b", { kind: "lead", lead: leadB }, null, 0, leadA),
        );
        const adopted = yield* supervision.dispatch(
          reparentCmd("cmd:b-worker", worker, null, 0, leadB),
        );
        expect(adopted.edge?.revision).toBe(1);
        expect(adopted.edge?.parent).toEqual(leadB);

        // Execution lineage, project, runtimeMode, and worktree remain completely untouched.
        const workerAfter = yield* projections.getThread(workerThread);
        expect(workerAfter.lineage).toEqual(workerBefore.lineage);
        expect(workerAfter.linkOrigin).toEqual(workerBefore.linkOrigin);
        expect(workerAfter.runtimeMode).toBe(workerBefore.runtimeMode);
        expect(workerAfter.worktreePath).toBe(workerBefore.worktreePath);
        expect(workerAfter.projectId).toBe(PROJECT_B);

        // Reject self-parenting, indirect cycle, and lead supervising pm.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd("cmd:self", { kind: "lead", lead: leadA }, pm, 1, leadA),
            ),
          )).reason,
        ).toBe("cycle");
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd("cmd:indirect-cycle", { kind: "lead", lead: leadA }, pm, 1, leadB),
            ),
          )).reason,
        ).toBe("cycle");
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd("cmd:lead-over-pm", { kind: "lead", lead: pm }, null, 0, leadB),
            ),
          )).reason,
        ).toBe("invalid_role");

        // Concurrent inverse moves: one commits, the inverse rejects with cycle.
        const outcomes = yield* Effect.all(
          [
            supervision
              .dispatch(reparentCmd("cmd:c-under-d", { kind: "lead", lead: leadC }, null, 0, leadD))
              .pipe(Effect.result),
            supervision
              .dispatch(reparentCmd("cmd:d-under-c", { kind: "lead", lead: leadD }, null, 0, leadC))
              .pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
        const failed = outcomes.find(Result.isFailure);
        assert.isDefined(failed);
        expect(failed.failure.reason).toBe("cycle");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces reparent CAS, reversible detach with previousParent tombstone, and bidirectional worker-alias rejection",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const leadAThread = ThreadId.make("thread:cas-a");
        const leadBThread = ThreadId.make("thread:cas-b");
        const workerThread = ThreadId.make("thread:cas-worker");
        yield* createThread(leadAThread);
        yield* createThread(leadBThread);
        yield* createThread(workerThread);

        const leadA = leadRef("lead:cas-a");
        const leadB = leadRef("lead:cas-b");
        const worker = workerSubject(workerThread);

        yield* supervision.dispatch(bindCmd("cmd:cas-bind-a", leadA, "lead", leadAThread));
        yield* supervision.dispatch(bindCmd("cmd:cas-bind-b", leadB, "lead", leadBThread));

        // Direction 1: reject adopting an actively bound lead thread as a worker.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd("cmd:alias-lead-as-worker", workerSubject(leadBThread), null, 0, leadA),
            ),
          )).reason,
        ).toBe("invalid_role");

        // Adopt worker under leadA (rev 0 -> 1).
        yield* supervision.dispatch(reparentCmd("cmd:cas-adopt", worker, null, 0, leadA));

        // Direction 2: reject binding a lead onto a thread actively adopted as a worker.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              bindCmd("cmd:alias-worker-as-lead", leadRef("lead:alias"), "lead", workerThread),
            ),
          )).reason,
        ).toBe("invalid_role");

        // Stale CAS rejects wrong expectedRevision.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(reparentCmd("cmd:cas-stale-rev", worker, leadA, 0, leadB)),
          )).reason,
        ).toBe("stale_edge");

        // Reversible detach (parent: null, rev 1 -> 2, previousParent = leadA) and re-attach.
        const detached = yield* supervision.dispatch(
          reparentCmd("cmd:cas-detach", worker, leadA, 1, null),
        );
        expect(detached.edge?.parent).toBeNull();
        expect(detached.edge?.previousParent).toEqual(leadA);
        expect(detached.edge?.revision).toBe(2);

        const reattached = yield* supervision.dispatch(
          reparentCmd("cmd:cas-reattach", worker, null, 2, leadB),
        );
        expect(reattached.edge?.parent).toEqual(leadB);
        expect(reattached.edge?.previousParent).toBeNull();
        expect(reattached.edge?.revision).toBe(3);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces callerMaxRuntimeMode and callerLinkOrigin on bind, rotation, retired-lead rebind, reparent/detach, and retire",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const fullPmThread = ThreadId.make("thread:sec-full-pm");
        const narrowPmThread = ThreadId.make("thread:sec-narrow-pm");
        const leadFullThread = ThreadId.make("thread:sec-lead-full");
        const leadAutoThread = ThreadId.make("thread:sec-lead-auto");
        const leadNarrowThread = ThreadId.make("thread:sec-lead-narrow");
        const workerFullThread = ThreadId.make("thread:sec-worker-full");
        const workerNarrowThread = ThreadId.make("thread:sec-worker-narrow");
        const linkAThread = ThreadId.make("thread:sec-link-a");

        const linkOriginA: OrchestrationV2LinkOrigin = { sessionId: "link-a", label: "Link A" };
        const linkOriginB: OrchestrationV2LinkOrigin = { sessionId: "link-b", label: "Link B" };

        yield* createThread(fullPmThread, { runtimeMode: "full-access" });
        yield* createThread(narrowPmThread, { runtimeMode: "approval-required" });
        yield* createThread(leadFullThread, { runtimeMode: "full-access" });
        yield* createThread(leadAutoThread, { runtimeMode: "auto-accept-edits" });
        yield* createThread(leadNarrowThread, { runtimeMode: "approval-required" });
        yield* createThread(workerFullThread, { runtimeMode: "full-access" });
        yield* createThread(workerNarrowThread, { runtimeMode: "approval-required" });
        yield* createThread(linkAThread, {
          runtimeMode: "approval-required",
          linkOrigin: linkOriginA,
        });

        const fullPm = leadRef("pm:sec-full");
        const narrowPm = leadRef("pm:sec-narrow");
        const lead = leadRef("lead:sec-main");
        const rebindLead = leadRef("lead:sec-rebind");
        const linkLead = leadRef("lead:link-a");

        yield* supervision.dispatch(bindCmd("cmd:sec-full-pm", fullPm, "pm", fullPmThread));
        yield* supervision.dispatch(bindCmd("cmd:sec-narrow-pm", narrowPm, "pm", narrowPmThread));
        yield* supervision.dispatch(bindCmd("cmd:sec-lead", lead, "lead", leadFullThread));
        yield* supervision.dispatch(
          reparentCmd("cmd:sec-w-full", workerSubject(workerFullThread), null, 0, lead),
        );
        yield* supervision.dispatch(
          reparentCmd("cmd:sec-w-narrow", workerSubject(workerNarrowThread), null, 0, fullPm),
        );

        // 1. Detach caller-mode rejection against high-mode child AND high-mode existing parent.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd("cmd:sec-detach-child", workerSubject(workerFullThread), lead, 1, null),
              { callerMaxRuntimeMode: "approval-required" },
            ),
          )).reason,
        ).toBe("capability_denied");
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd(
                "cmd:sec-detach-parent",
                workerSubject(workerNarrowThread),
                fullPm,
                1,
                null,
              ),
              { callerMaxRuntimeMode: "approval-required" },
            ),
          )).reason,
        ).toBe("capability_denied");

        // 2. Rotation caller-mode rejection and child-ceiling rejection.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              bindCmd("cmd:sec-rot-caller", lead, "lead", leadAutoThread, {
                expectedGeneration: 1,
                expectedThread: leadFullThread,
              }),
              { callerMaxRuntimeMode: "auto-accept-edits" },
            ),
          )).reason,
        ).toBe("capability_denied");
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              bindCmd("cmd:sec-rot-child", lead, "lead", leadAutoThread, {
                expectedGeneration: 1,
                expectedThread: leadFullThread,
              }),
            ),
          )).reason,
        ).toBe("capability_denied");

        // 3. Retire caller-mode rejection.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              {
                type: "lead.retire",
                commandId: CommandId.make("cmd:sec-retire-narrow"),
                lead,
                expectedGeneration: PositiveInt.make(1),
              },
              { callerMaxRuntimeMode: "approval-required" },
            ),
          )).reason,
        ).toBe("capability_denied");

        // 4. Retired-lead rebind parent-ceiling rejection against existing parent edge.
        yield* supervision.dispatch(
          bindCmd("cmd:sec-rebind-init", rebindLead, "lead", leadNarrowThread),
        );
        yield* supervision.dispatch(
          reparentCmd("cmd:sec-rebind-edge", { kind: "lead", lead: rebindLead }, null, 0, narrowPm),
        );
        yield* supervision.dispatch({
          type: "lead.retire",
          commandId: CommandId.make("cmd:sec-rebind-retire"),
          lead: rebindLead,
          expectedGeneration: PositiveInt.make(1),
        });
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              bindCmd("cmd:sec-rebind-escalate", rebindLead, "lead", leadAutoThread, {
                expectedGeneration: 1,
                expectedThread: null,
              }),
            ),
          )).reason,
        ).toBe("capability_denied");

        // 5. callerLinkOrigin enforcement on bind & retire.
        expect(
          (yield* Effect.flip(
            supervision.dispatch(bindCmd("cmd:sec-link-wrong", linkLead, "lead", linkAThread), {
              callerLinkOrigin: linkOriginB,
            }),
          )).reason,
        ).toBe("capability_denied");
        yield* supervision.dispatch(bindCmd("cmd:sec-link-ok", linkLead, "lead", linkAThread), {
          callerLinkOrigin: linkOriginA,
        });
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              {
                type: "lead.retire",
                commandId: CommandId.make("cmd:sec-link-retire-wrong"),
                lead: linkLead,
                expectedGeneration: PositiveInt.make(1),
              },
              { callerLinkOrigin: linkOriginB },
            ),
          )).reason,
        ).toBe("capability_denied");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "releases direct adopted children non-destructively on lead retirement and physical thread deletion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          yield* supervision.start();

          const leadAThread = ThreadId.make("thread:retire-a");
          const leadBThread = ThreadId.make("thread:retire-b");
          const workerAThread = ThreadId.make("thread:retire-worker-a");
          const workerBThread = ThreadId.make("thread:retire-worker-b");
          yield* createThread(leadAThread);
          yield* createThread(leadBThread);
          yield* createThread(workerAThread);
          yield* createThread(workerBThread);

          const leadA = leadRef("lead:retire-a");
          const leadB = leadRef("lead:retire-b");
          const workerA = workerSubject(workerAThread);
          const workerB = workerSubject(workerBThread);

          yield* supervision.dispatch(bindCmd("cmd:ret-bind-a", leadA, "lead", leadAThread));
          yield* supervision.dispatch(bindCmd("cmd:ret-bind-b", leadB, "lead", leadBThread));
          yield* supervision.dispatch(
            reparentCmd("cmd:ret-a-b", { kind: "lead", lead: leadB }, null, 0, leadA),
          );
          yield* supervision.dispatch(reparentCmd("cmd:ret-a-wa", workerA, null, 0, leadA));
          yield* supervision.dispatch(reparentCmd("cmd:ret-b-wb", workerB, null, 0, leadB));

          // Retiring leadA releases direct children intact and leaves leadB -> workerB untouched.
          const retired = yield* supervision.dispatch({
            type: "lead.retire",
            commandId: CommandId.make("cmd:ret-retire-a"),
            lead: leadA,
            expectedGeneration: PositiveInt.make(1),
          });
          expect(retired.binding?.state).toBe("retired");
          expect(retired.detachedChildren).toHaveLength(2);
          expect((yield* supervision.getEdgeForSubject(workerA))?.parent).toBeNull();
          expect((yield* supervision.getEdgeForSubject(workerA))?.previousParent).toEqual(leadA);
          expect((yield* supervision.getEdgeForSubject(workerB))?.parent).toEqual(leadB);
          expect((yield* projections.getThread(workerAThread)).deletedAt).toBeNull();
          expect((yield* projections.getThread(leadBThread)).deletedAt).toBeNull();

          // Deleting leadB's physical thread automatically retires leadB and releases workerB intact.
          const waitRetired = yield* Effect.forkChild(
            supervision.changes.pipe(
              Stream.filter((snap) =>
                snap.bindings.some(
                  (binding) => binding.lead.leadId === leadB.leadId && binding.state === "retired",
                ),
              ),
              Stream.runHead,
            ),
          );
          yield* engine.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("cmd:delete-lead-b-thread"),
            threadId: leadBThread,
          });
          yield* Fiber.join(waitRetired);
          expect(yield* supervision.onThreadRemoved(leadBThread)).toEqual([]);
          expect(yield* supervision.getActiveBinding(leadB)).toBeNull();
          const workerBEdge = yield* supervision.getEdgeForSubject(workerB);
          expect(workerBEdge?.parent).toBeNull();
          expect(workerBEdge?.previousParent).toEqual(leadB);
          expect((yield* projections.getThread(workerBThread)).deletedAt).toBeNull();
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "fails closed on unverified remote targets and rejects local provider-native subagents",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const sql = yield* SqlClient.SqlClient;
        const localLeadThread = ThreadId.make("thread:remote-local-lead");
        const nativeSubagent = ThreadId.make("thread:native-subagent");
        yield* createThread(localLeadThread, { runtimeMode: "auto-accept-edits" });
        yield* createThread(nativeSubagent, { runtimeMode: "auto-accept-edits" });
        // Mark thread as a provider-native subagent in projection storage.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(
            payload_json,
            '$.creationSource', 'provider',
            '$.lineage.relationshipToParent', 'subagent'
          )
          WHERE thread_id = ${nativeSubagent}
        `;

        const localLead = leadRef("lead:remote-local");
        yield* supervision.dispatch(
          bindCmd("cmd:rem-bind-local", localLead, "lead", localLeadThread),
        );

        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd(
                "cmd:rem-unverified",
                workerSubject(ThreadId.make("thread:remote-worker"), PROJECT_B, REMOTE_ENV),
                null,
                0,
                localLead,
              ),
            ),
          )).reason,
        ).toBe("target_unavailable");

        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd("cmd:native-denied", workerSubject(nativeSubagent), null, 0, localLead),
            ),
          )).reason,
        ).toBe("target_unavailable");

        // Remote environment IDs are rejected cleanly in PR B1 on bind and reparent.
        const badRemoteBind = {
          ...bindCmd("cmd:r3-remote-bind", localLead, "lead", localLeadThread),
          target: { environmentId: REMOTE_ENV, projectId: PROJECT_B, threadId: localLeadThread },
        };
        const badRemoteParent = reparentCmd(
          "cmd:r3-remote-parent",
          workerSubject(localLeadThread),
          null,
          0,
          leadRef("lead:remote", REMOTE_ENV),
        );
        expect((yield* Effect.flip(supervision.dispatch(badRemoteBind))).reason).toBe(
          "target_unavailable",
        );
        expect((yield* Effect.flip(supervision.dispatch(badRemoteParent))).reason).toBe(
          "target_unavailable",
        );
        const badEnv = EnvironmentId.make("env:\uD800bad");
        expect(leadRefKey({ homeEnvironmentId: badEnv, leadId: localLead.leadId })).toContain(
          "lead",
        );
        expect(
          supervisedSubjectKey(workerSubject(ThreadId.make("t:\uD800"), PROJECT_A, badEnv)),
        ).toContain("worker");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "authorizes direct children on lead.retire, preserves single worker edge across project moves, cleans up removed workers and startup reconciliation, and bounds moved subtree depth",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const engine = yield* Orchestrator.OrchestratorV2;
          const sql = yield* SqlClient.SqlClient;

          // 1. lead.retire rejects narrow caller when a direct child was promoted above callerMaxRuntimeMode.
          const narrowLeadThread = ThreadId.make("thread:r1-retire-lead");
          const promotedWorker = ThreadId.make("thread:r1-promoted-worker");
          yield* createThread(narrowLeadThread, { runtimeMode: "approval-required" });
          yield* createThread(promotedWorker, { runtimeMode: "approval-required" });
          const retireLead = leadRef("lead:r1-retire-guard");
          yield* supervision.dispatch(
            bindCmd("cmd:r1-ret-bind", retireLead, "lead", narrowLeadThread),
          );
          yield* supervision.dispatch(
            reparentCmd("cmd:r1-ret-adopt", workerSubject(promotedWorker), null, 0, retireLead),
          );
          // Promote child worker to full-access in projection storage.
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
            WHERE thread_id = ${promotedWorker}
          `;
          expect(
            (yield* Effect.flip(
              supervision.dispatch(
                {
                  type: "lead.retire",
                  commandId: CommandId.make("cmd:r1-ret-narrow-denied"),
                  lead: retireLead,
                  expectedGeneration: PositiveInt.make(1),
                },
                { callerMaxRuntimeMode: "approval-required" },
              ),
            )).reason,
          ).toBe("capability_denied");

          // 2. One active worker edge per physical thread across project moves, preserving revision.
          const lead2Thread = ThreadId.make("thread:r1-projmove-lead2");
          const movingWorker = ThreadId.make("thread:r1-moving-worker");
          yield* createThread(lead2Thread);
          yield* createThread(movingWorker, { projectId: PROJECT_A });
          const lead2 = leadRef("lead:r1-projmove-2");
          yield* supervision.dispatch(bindCmd("cmd:r1-pm-bind2", lead2, "lead", lead2Thread));
          const adoptedA = yield* supervision.dispatch(
            reparentCmd("cmd:r1-pm-adopt", workerSubject(movingWorker, PROJECT_A), null, 0, lead2),
          );
          expect(adoptedA.edge?.revision).toBe(1);
          // Move worker thread to PROJECT_B in projection and reparent with new projectId.
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET project_id = ${PROJECT_B},
                payload_json = json_set(payload_json, '$.projectId', ${PROJECT_B})
            WHERE thread_id = ${movingWorker}
          `;
          // Stale revision 0 must fail — edge identity is physical thread (env, threadId).
          expect(
            (yield* Effect.flip(
              supervision.dispatch(
                reparentCmd(
                  "cmd:r1-pm-stale",
                  workerSubject(movingWorker, PROJECT_B),
                  null,
                  0,
                  lead2,
                ),
              ),
            )).reason,
          ).toBe("stale_edge");
          const movedEdge = yield* supervision.dispatch(
            reparentCmd("cmd:r1-pm-move", workerSubject(movingWorker, PROJECT_B), lead2, 1, lead2),
          );
          expect(movedEdge.edge?.revision).toBe(2);
          expect(
            (yield* supervision.snapshot()).edges.filter(
              (edge) => edge.child.kind === "worker" && edge.child.threadId === movingWorker,
            ),
          ).toHaveLength(1);

          // 3. Reject departed (movedTo) local threads on adoption.
          const departedThread = ThreadId.make("thread:r1-departed");
          yield* createThread(departedThread);
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(
              payload_json,
              '$.handoff',
              json('{"state":"departed","handoffId":"handoff:1","environmentId":"env:remote-bot","label":"Bot","threadId":"thread:dest"}')
            )
            WHERE thread_id = ${departedThread}
          `;
          expect(
            (yield* Effect.flip(
              supervision.dispatch(
                reparentCmd("cmd:r1-departed-adopt", workerSubject(departedThread), null, 0, lead2),
              ),
            )).reason,
          ).toBe("target_unavailable");

          // 4. Startup reconciliation cleans up deleted lead and archived worker missed before start(), while delayed onThreadRemoved ignores live threads.
          const missedLeadThread = ThreadId.make("thread:r1-missed-lead");
          const missedWorkerThread = ThreadId.make("thread:r1-missed-worker");
          yield* createThread(missedLeadThread);
          yield* createThread(missedWorkerThread);
          const missedLead = leadRef("lead:r1-missed");
          yield* supervision.dispatch(
            bindCmd("cmd:r1-missed-bind", missedLead, "lead", missedLeadThread),
          );
          yield* supervision.dispatch(
            reparentCmd("cmd:r1-missed-adopt", workerSubject(missedWorkerThread), null, 0, lead2),
          );

          // Delayed onThreadRemoved on a live thread ignores it; detaching a missing edge returns stale_edge without phantom rows.
          expect(yield* supervision.onThreadRemoved(missedLeadThread)).toEqual([]);
          expect(yield* supervision.getActiveBinding(missedLead)).not.toBeNull();
          const phantom = workerSubject(ThreadId.make("thread:r3-phantom"));
          const detachMissing = yield* Effect.flip(
            supervision.dispatch(reparentCmd("cmd:r3-detach-missing", phantom, null, 0, null)),
          );
          expect(detachMissing.reason).toBe("stale_edge");
          expect(yield* supervision.getEdgeForSubject(phantom)).toBeNull();
          // Moving a bound lead thread to another project still permits retiring it cleanly.
          yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${PROJECT_B}, payload_json = json_set(payload_json, '$.projectId', ${PROJECT_B}) WHERE thread_id = ${narrowLeadThread}`;
          yield* supervision.dispatch({
            type: "lead.retire",
            commandId: CommandId.make("cmd:r3-retire-moved-project-lead"),
            lead: retireLead,
            expectedGeneration: PositiveInt.make(1),
          });
          expect(yield* supervision.getActiveBinding(retireLead)).toBeNull();

          // Remove threads BEFORE calling start() to simulate missed lifecycle events during downtime.
          yield* engine.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("cmd:r1-del-missed-lead"),
            threadId: missedLeadThread,
          });
          yield* engine.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("cmd:r1-arch-missed-worker"),
            threadId: missedWorkerThread,
          });

          yield* supervision.start();
          expect(yield* supervision.getActiveBinding(missedLead)).toBeNull();
          const reconciledWorkerEdge = yield* supervision.getEdgeForSubject(
            workerSubject(missedWorkerThread),
          );
          expect(reconciledWorkerEdge?.parent).toBeNull();
          expect(reconciledWorkerEdge?.previousParent).toEqual(lead2);
          expect(reconciledWorkerEdge?.revision).toBe(2);

          // 5. MAX_SUPERVISION_DEPTH accounts for moved subtree height (30 + 1 + 2 = 33 > 32 rejected, 29 + 1 + 2 = 32 allowed).
          const chainRefs: Array<LeadRef> = [];
          for (let i = 0; i <= 30; i += 1) {
            const tid = ThreadId.make(`thread:depth-chain-${i}`);
            yield* createThread(tid);
            const ref = leadRef(`lead:depth-chain-${i}`);
            chainRefs.push(ref);
            yield* supervision.dispatch(bindCmd(`cmd:depth-bind-${i}`, ref, "lead", tid));
            if (i > 0) {
              yield* supervision.dispatch(
                reparentCmd(
                  `cmd:depth-link-${i}`,
                  { kind: "lead", lead: ref },
                  null,
                  0,
                  chainRefs[i - 1]!,
                ),
              );
            }
          }
          const subRefs: Array<LeadRef> = [];
          for (let j = 0; j < 3; j += 1) {
            const tid = ThreadId.make(`thread:depth-sub-${j}`);
            yield* createThread(tid);
            const ref = leadRef(`lead:depth-sub-${j}`);
            subRefs.push(ref);
            yield* supervision.dispatch(bindCmd(`cmd:depth-sub-bind-${j}`, ref, "lead", tid));
            if (j > 0) {
              yield* supervision.dispatch(
                reparentCmd(
                  `cmd:depth-sub-link-${j}`,
                  { kind: "lead", lead: ref },
                  null,
                  0,
                  subRefs[j - 1]!,
                ),
              );
            }
          }
          // Attaching height-2 subtree under depth-30 node would create depth 33 (> 32).
          expect(
            (yield* Effect.flip(
              supervision.dispatch(
                reparentCmd(
                  "cmd:depth-overflow",
                  { kind: "lead", lead: subRefs[0]! },
                  null,
                  0,
                  chainRefs[30]!,
                ),
              ),
            )).reason,
          ).toBe("cycle");
          // Attaching height-2 subtree under depth-29 node reaches exact depth 32 and succeeds.
          const exactDepth = yield* supervision.dispatch(
            reparentCmd(
              "cmd:depth-exact",
              { kind: "lead", lead: subRefs[0]! },
              null,
              0,
              chainRefs[29]!,
            ),
          );
          expect(exactDepth.edge?.parent).toEqual(chainRefs[29]);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces interactionMode ceilings, caller-scoped receipts with pre-replay auth, and retired-lead rebind mode checks",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;

        const defaultThread = ThreadId.make("thread:im-default");
        const planThread = ThreadId.make("thread:im-plan");
        const workerDefault = ThreadId.make("thread:im-worker-default");
        const leadNextPlan = ThreadId.make("thread:im-next-plan");
        const parentPlanThread = ThreadId.make("thread:im-parent-plan");
        yield* createThread(defaultThread, { interactionMode: "default" });
        yield* createThread(planThread, { interactionMode: "plan" });
        yield* createThread(workerDefault, { interactionMode: "default" });
        yield* createThread(leadNextPlan, { interactionMode: "plan" });
        yield* createThread(parentPlanThread, { interactionMode: "plan" });

        const leadA = leadRef("lead:im-a");
        const leadParent = leadRef("lead:im-parent");
        const leadChild = leadRef("lead:im-child");

        // A plan-ceiling caller cannot bind a default-interactionMode thread.
        const deniedPlanCaller = yield* Effect.flip(
          supervision.dispatch(bindCmd("cmd:im-1", leadA, "lead", defaultThread), {
            callerMaxRuntimeMode: "full-access",
            callerMaxInteractionMode: "plan",
            callerNamespace: "client:narrow",
          }),
        );
        expect(deniedPlanCaller.reason).toBe("capability_denied");

        // Two independent MCP namespaces using the exact same commandId do not collide or leak receipts.
        const firstController = yield* supervision.dispatch(
          bindCmd("cmd:shared-id", leadA, "lead", defaultThread),
          {
            callerMaxRuntimeMode: "full-access",
            callerMaxInteractionMode: "default",
            callerNamespace: "client:controller-a",
          },
        );
        expect(firstController.replayed).toBe(false);

        const secondController = yield* supervision.dispatch(
          bindCmd("cmd:shared-id", leadParent, "lead", parentPlanThread),
          {
            callerMaxRuntimeMode: "full-access",
            callerMaxInteractionMode: "plan",
            callerNamespace: "client:controller-b",
          },
        );
        expect(secondController.replayed).toBe(false);
        expect(secondController.binding?.lead).toEqual(leadParent);

        // Replaying controller-a's commandId after narrowing its ceiling fails authorization BEFORE replay.
        const replayDeniedAfterNarrow = yield* Effect.flip(
          supervision.dispatch(bindCmd("cmd:shared-id", leadA, "lead", defaultThread), {
            callerMaxRuntimeMode: "full-access",
            callerMaxInteractionMode: "plan",
            callerNamespace: "client:controller-a",
          }),
        );
        expect(replayDeniedAfterNarrow.reason).toBe("capability_denied");

        // Same controller with matching ceiling still replays cleanly.
        const replayOk = yield* supervision.dispatch(
          bindCmd("cmd:shared-id", leadA, "lead", defaultThread),
          {
            callerMaxRuntimeMode: "full-access",
            callerMaxInteractionMode: "default",
            callerNamespace: "client:controller-a",
          },
        );
        expect(replayOk.replayed).toBe(true);

        // Retired-lead rebind enforces parent non-increasing mode checks.
        yield* supervision.dispatch(bindCmd("cmd:im-child-bind", leadChild, "lead", planThread));
        yield* supervision.dispatch(
          reparentCmd("cmd:im-link-child", { kind: "lead", lead: leadChild }, null, 0, leadParent),
        );
        yield* supervision.dispatch({
          type: "lead.retire",
          commandId: CommandId.make("cmd:im-child-retire"),
          lead: leadChild,
          expectedGeneration: PositiveInt.make(1),
        });
        // Rebinding retired leadChild onto a default-interactionMode thread while parent is plan must fail.
        const rebindAboveParent = yield* Effect.flip(
          supervision.dispatch(
            bindCmd("cmd:im-child-rebind-bad", leadChild, "lead", workerDefault, {
              expectedGeneration: 1,
              expectedThread: null,
            }),
          ),
        );
        expect(rebindAboveParent.reason).toBe("capability_denied");

        // Rebinding onto a plan thread under plan parent succeeds.
        const rebindOk = yield* supervision.dispatch(
          bindCmd("cmd:im-child-rebind-ok", leadChild, "lead", leadNextPlan, {
            expectedGeneration: 1,
            expectedThread: null,
          }),
        );
        expect(rebindOk.binding?.generation).toBe(2);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("withdraws only the invalid edge's wakes in the mode-detach transaction", () =>
    Effect.gen(function* () {
      const supervision = yield* LeadSupervision.LeadSupervision;
      const engine = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const worker = ThreadId.make("worker");
      const target = ThreadId.make("target");
      const lead = leadRef("lead");
      yield* createThread(worker, { interactionMode: "default" });
      yield* createThread(target, { interactionMode: "default" });
      yield* supervision.dispatch(bindCmd("bind", lead, "lead", target));
      yield* supervision.dispatch(reparentCmd("adopt", workerSubject(worker), null, 0, lead));
      expect((yield* supervision.listActiveSupervisedLocalTargets())[0]?.revision).toBe(1);
      for (const state of ["pending", "blocked", "dispatched", "acknowledged", "other"]) {
        yield* sql`
          INSERT INTO shuv_supervisor_deliveries (
            event_key, recipient_home_environment_id, recipient_lead_id, source_environment_id,
            source_thread_id, event_kind, payload_fingerprint, payload_json, state, created_at, updated_at
          ) VALUES (${state}, ${HOME_ENV}, ${lead.leadId}, ${HOME_ENV},
            ${state === "other" ? "other" : worker}, 'completion', 'hash', '{}',
            ${state === "other" ? "pending" : state}, 't', 't')
        `;
      }
      yield* engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("narrow"),
        threadId: target,
        interactionMode: "plan",
      });
      yield* sql`CREATE TRIGGER refuse_withdrawal BEFORE UPDATE ON shuv_supervisor_deliveries
        BEGIN SELECT RAISE(ABORT, 'withdrawal failed'); END`;
      expect((yield* Effect.flip(supervision.revalidateThreadModes(target))).reason).toBe(
        "persistence_error",
      );
      expect((yield* supervision.getEdgeForSubject(workerSubject(worker)))?.parent).toEqual(lead);
      yield* sql`DROP TRIGGER refuse_withdrawal`;
      expect(yield* supervision.revalidateThreadModes(target)).toHaveLength(1);
      expect(
        yield* sql`
        SELECT event_key, state, cancellation_kind FROM shuv_supervisor_deliveries ORDER BY event_key
      `,
      ).toEqual([
        { event_key: "acknowledged", state: "acknowledged", cancellation_kind: null },
        { event_key: "blocked", state: "cancelled", cancellation_kind: "final" },
        { event_key: "dispatched", state: "cancelling", cancellation_kind: "final" },
        { event_key: "other", state: "pending", cancellation_kind: null },
        { event_key: "pending", state: "cancelled", cancellation_kind: "final" },
      ]);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("reports bindings, edges and delivery counts without payload text", () =>
    Effect.gen(function* () {
      const supervision = yield* LeadSupervision.LeadSupervision;
      const sql = yield* SqlClient.SqlClient;
      const worker = ThreadId.make("status-worker");
      const target = ThreadId.make("status-target");
      const lead = leadRef("status-lead");
      yield* createThread(worker, { interactionMode: "default" });
      yield* createThread(target, { interactionMode: "default" });
      yield* supervision.dispatch(bindCmd("status-bind", lead, "lead", target));
      yield* supervision.dispatch(
        reparentCmd("status-adopt", workerSubject(worker), null, 0, lead),
      );

      const empty = yield* supervision.status();
      expect(empty.environmentId).toBe(HOME_ENV);
      expect(empty.bindings).toHaveLength(1);
      expect(empty.edges).toHaveLength(1);
      expect(empty.deliveryCounts).toEqual({ total: 0, byState: [] });

      const secret = "SECRET-WAKE-PAYLOAD-TEXT";
      const payload = JSON.stringify({ text: secret, summary: secret });
      for (const [eventKey, state] of [
        ["delivery-acknowledged", "acknowledged"],
        ["delivery-pending", "pending"],
      ] as const) {
        yield* sql`
          INSERT INTO shuv_supervisor_deliveries (
            event_key, recipient_home_environment_id, recipient_lead_id, source_environment_id,
            source_thread_id, event_kind, payload_fingerprint, payload_json, state, created_at,
            updated_at
          ) VALUES (${eventKey}, ${HOME_ENV}, ${lead.leadId}, ${HOME_ENV}, ${worker},
            'completion', 'hash', ${payload}, ${state}, 't', 't')
        `;
      }

      const status = yield* supervision.status();
      expect(status.deliveryCounts).toEqual({
        total: 2,
        byState: [
          { state: "pending", count: 1 },
          { state: "acknowledged", count: 1 },
        ],
      });
      expect(JSON.stringify(status)).not.toContain(secret);
      expect(status.bindings[0]?.lead).toEqual(lead);
      expect(status.edges[0]?.child).toEqual(workerSubject(worker));
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "revalidates runtime/interaction mode changes and syncs project moves via lifecycle events and startup reconciliation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const supervision = yield* LeadSupervision.LeadSupervision;

          const leadThread = ThreadId.make("thread:reval-lead");
          const workerThread = ThreadId.make("thread:reval-worker");
          yield* createThread(leadThread, { runtimeMode: "auto", interactionMode: "default" });
          yield* createThread(workerThread, {
            runtimeMode: "approval-required",
            interactionMode: "plan",
          });

          const lead = leadRef("lead:reval");
          const worker = workerSubject(workerThread);
          yield* supervision.dispatch(bindCmd("cmd:reval-bind", lead, "lead", leadThread));
          yield* supervision.dispatch(reparentCmd("cmd:reval-adopt", worker, null, 0, lead));

          yield* supervision.start();

          const waitForSnapshot = (
            predicate: (snap: {
              readonly bindings: ReadonlyArray<{
                readonly lead: LeadRef;
                readonly state: string;
                readonly target: { readonly projectId: ProjectId };
              }>;
              readonly edges: ReadonlyArray<{
                readonly child: SupervisedSubject;
                readonly parent: LeadRef | null;
              }>;
            }) => boolean,
          ) =>
            Stream.runHead(supervision.changes.pipe(Stream.filter(predicate))).pipe(
              Effect.forkScoped,
            );

          // Move worker and lead to PROJECT_B via thread.metadata-updated events.
          const movedFiber = yield* waitForSnapshot((snap) => {
            const binding = snap.bindings.find(
              (b) => b.lead.leadId === lead.leadId && b.state === "active",
            );
            const edge = snap.edges.find(
              (e) => e.child.kind === "worker" && e.child.threadId === workerThread,
            );
            return (
              binding?.target.projectId === PROJECT_B &&
              edge?.child.kind === "worker" &&
              edge.child.projectId === PROJECT_B
            );
          });
          const now = yield* DateTime.now;
          const workerProj = yield* projections.getThread(workerThread);
          const leadProj = yield* projections.getThread(leadThread);
          yield* eventSink.write({
            events: [
              {
                id: "ev:reval-move-worker" as never,
                type: "thread.metadata-updated",
                threadId: workerThread,
                occurredAt: now,
                payload: { ...workerProj, projectId: PROJECT_B, updatedAt: now },
              },
              {
                id: "ev:reval-move-lead" as never,
                type: "thread.metadata-updated",
                threadId: leadThread,
                occurredAt: now,
                payload: { ...leadProj, projectId: PROJECT_B, updatedAt: now },
              },
            ],
          });
          yield* Fiber.join(movedFiber);
          expect((yield* supervision.getActiveBinding(lead))?.target.projectId).toBe(PROJECT_B);
          const movedEdge = yield* supervision.getEdgeForSubject(worker);
          expect(movedEdge?.child.kind === "worker" ? movedEdge.child.projectId : null).toBe(
            PROJECT_B,
          );

          // Promoting worker runtimeMode above lead's "auto" automatically detaches the invalid edge.
          const detachedAfterPromote = yield* waitForSnapshot((snap) =>
            snap.edges.some(
              (e) =>
                e.child.kind === "worker" && e.child.threadId === workerThread && e.parent === null,
            ),
          );
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:reval-promote-worker"),
            threadId: workerThread,
            runtimeMode: "full-access",
          });
          yield* Fiber.join(detachedAfterPromote);
          expect((yield* supervision.getEdgeForSubject(worker))?.parent).toBeNull();
          const detached = (yield* supervision.snapshot()).edges[0]!;
          expect(detached).toMatchObject({
            parent: null,
            revision: 2,
          });

          // Re-adopt after lowering worker back to auto, then narrow lead interactionMode to plan -> detaches!
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:reval-lower-worker"),
            threadId: workerThread,
            runtimeMode: "auto",
          });
          yield* engine.dispatch({
            type: "thread.interaction-mode.set",
            commandId: CommandId.make("cmd:reval-worker-default-im"),
            threadId: workerThread,
            interactionMode: "default",
          });
          yield* supervision.dispatch(
            reparentCmd(
              "cmd:reval-readopt",
              workerSubject(workerThread, PROJECT_B),
              null,
              detached.revision,
              lead,
            ),
          );
          const detachedAfterNarrow = yield* waitForSnapshot((snap) =>
            snap.edges.some(
              (e) =>
                e.child.kind === "worker" && e.child.threadId === workerThread && e.parent === null,
            ),
          );
          yield* engine.dispatch({
            type: "thread.interaction-mode.set",
            commandId: CommandId.make("cmd:reval-narrow-lead-im"),
            threadId: leadThread,
            interactionMode: "plan",
          });
          yield* Fiber.join(detachedAfterNarrow);
          expect((yield* supervision.getEdgeForSubject(worker))?.parent).toBeNull();
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces full affected-thread auth on detach and retire replays after caller narrowing",
    () => {
      return Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;

        // Full affected-thread replay auth: detach/retire replays re-check previousParent / previously detached children.
        const fullLeadThread = ThreadId.make("thread:replay-full-lead");
        const autoWorkerThread = ThreadId.make("thread:replay-auto-worker");
        yield* createThread(fullLeadThread, { runtimeMode: "full-access" });
        yield* createThread(autoWorkerThread, { runtimeMode: "auto" });
        const fullLead = leadRef("lead:replay-full");
        const autoWorker = workerSubject(autoWorkerThread);
        yield* supervision.dispatch(bindCmd("cmd:rep-bind", fullLead, "lead", fullLeadThread));
        yield* supervision.dispatch(reparentCmd("cmd:rep-adopt", autoWorker, null, 0, fullLead));

        // Detach by full-access controller succeeds.
        const detachCmd = reparentCmd("cmd:rep-detach", autoWorker, fullLead, 1, null);
        const detached = yield* supervision.dispatch(detachCmd, {
          callerMaxRuntimeMode: "full-access",
          callerNamespace: "client:replay-auth",
        });
        expect(detached.replayed).toBe(false);

        // Replaying that detach after narrowing caller to "auto" must fail because previousParent is full-access!
        const detachReplayDenied = yield* Effect.flip(
          supervision.dispatch(detachCmd, {
            callerMaxRuntimeMode: "auto",
            callerNamespace: "client:replay-auth",
          }),
        );
        expect(detachReplayDenied.reason).toBe("capability_denied");
      }).pipe(Effect.provide(makeTestLayer()));
    },
  );

  it.effect(
    "validates remote targets authoritatively via t3_lead_target_inspect and enforces target modes and link access separately",
    () => {
      interface MockRemoteThread {
        readonly linkAccess: AuthMcpClientAccess;
        readonly exists: boolean;
        readonly active: boolean;
        readonly projectId: ProjectId | null;
        readonly runtimeMode: RuntimeMode | null;
        readonly interactionMode: ProviderInteractionMode | null;
      }
      const linksState = new Map<EnvironmentId, PeerLink>();
      const remoteThreads = new Map<string, MockRemoteThread>();
      let unreachableEnv: EnvironmentId | null = null;

      const makePeerLink = (
        envId: EnvironmentId,
        access: AuthMcpClientAccess,
        expiresAt: DateTime.Utc,
      ): PeerLink => ({
        environmentId: envId,
        label: `Peer ${envId}`,
        urls: ["https://peer.example"],
        access,
        linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
        expiresAt,
        lastReachedAt: null,
        lastError: null,
      });

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "lead-supervision-remote-inspect" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) => Effect.succeed(Option.fromNullishOr(linksState.get(envId))),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (input.environmentId === unreachableEnv) {
              return Effect.fail(
                PeerMcpClient.PeerTransportFailure.from({
                  kind: "unreachable",
                  label: "Remote",
                  urls: ["https://peer.example"],
                }),
              );
            }
            expect(input.tool).toBe("t3_lead_target_inspect");
            const threadId = input.arguments.threadId as ThreadId;
            const found = remoteThreads.get(`${input.environmentId}:${threadId}`);
            const result: LeadTargetInspectResult = found ?? {
              linkAccess: "full-access",
              exists: false,
              active: false,
              projectId: null,
              runtimeMode: null,
              interactionMode: null,
            };
            return Effect.succeed(result as never);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layer = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));

      return Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const future = DateTime.add(yield* DateTime.now, { hours: 24 });
        const remoteEnvB = EnvironmentId.make("env:remote-auto-link");

        linksState.set(REMOTE_ENV, makePeerLink(REMOTE_ENV, "full-access", future));
        linksState.set(remoteEnvB, makePeerLink(remoteEnvB, "auto", future));

        const narrowRemoteLeadThread = ThreadId.make("thread:remote-narrow-lead");
        remoteThreads.set(`${REMOTE_ENV}:${narrowRemoteLeadThread}`, {
          linkAccess: "full-access",
          exists: true,
          active: true,
          projectId: PROJECT_A,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        });

        const fullRemoteLeadThread = ThreadId.make("thread:remote-full-lead");
        remoteThreads.set(`${remoteEnvB}:${fullRemoteLeadThread}`, {
          linkAccess: "full-access",
          exists: true,
          active: true,
          projectId: PROJECT_A,
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        const autoRemoteLeadThread = ThreadId.make("thread:remote-auto-lead");
        remoteThreads.set(`${remoteEnvB}:${autoRemoteLeadThread}`, {
          linkAccess: "full-access",
          exists: true,
          active: true,
          projectId: PROJECT_A,
          runtimeMode: "auto",
          interactionMode: "default",
        });

        const inactiveRemoteThread = ThreadId.make("thread:remote-archived");
        remoteThreads.set(`${REMOTE_ENV}:${inactiveRemoteThread}`, {
          linkAccess: "full-access",
          exists: true,
          active: false,
          projectId: PROJECT_A,
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        const fullWorker = ThreadId.make("thread:local-full-worker");
        const autoWorker = ThreadId.make("thread:local-auto-worker");
        const narrowWorker = ThreadId.make("thread:local-narrow-worker");
        yield* createThread(fullWorker, { runtimeMode: "full-access", interactionMode: "default" });
        yield* createThread(autoWorker, { runtimeMode: "auto", interactionMode: "default" });
        yield* createThread(narrowWorker, {
          runtimeMode: "approval-required",
          interactionMode: "plan",
        });

        const narrowLead = leadRef("lead:remote-narrow");
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:bind-remote-narrow"),
          lead: narrowLead,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: {
            environmentId: REMOTE_ENV,
            projectId: PROJECT_A,
            threadId: narrowRemoteLeadThread,
          },
        });

        const fullChildDenied = yield* Effect.flip(
          supervision.dispatch(
            reparentCmd("cmd:adopt-full-denied", workerSubject(fullWorker), null, 0, narrowLead),
          ),
        );
        expect(fullChildDenied.reason).toBe("capability_denied");

        yield* supervision.dispatch(
          reparentCmd("cmd:adopt-narrow-ok", workerSubject(narrowWorker), null, 0, narrowLead),
        );

        const overLinkDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-remote-exceeds-link"),
            lead: leadRef("lead:remote-exceeds-link"),
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: remoteEnvB,
              projectId: PROJECT_A,
              threadId: fullRemoteLeadThread,
            },
          }),
        );
        expect(overLinkDenied.reason).toBe("capability_denied");

        const cappedLead = leadRef("lead:remote-auto-capped");
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:bind-remote-capped"),
          lead: cappedLead,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: {
            environmentId: remoteEnvB,
            projectId: PROJECT_A,
            threadId: autoRemoteLeadThread,
          },
        });
        const cappedDenied = yield* Effect.flip(
          supervision.dispatch(
            reparentCmd(
              "cmd:adopt-full-over-auto-link",
              workerSubject(fullWorker),
              null,
              0,
              cappedLead,
            ),
          ),
        );
        expect(cappedDenied.reason).toBe("capability_denied");
        yield* supervision.dispatch(
          reparentCmd("cmd:adopt-auto-ok", workerSubject(autoWorker), null, 0, cappedLead),
        );

        const projectMismatch = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-proj-mismatch"),
            lead: leadRef("lead:bad-proj"),
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_B,
              threadId: narrowRemoteLeadThread,
            },
          }),
        );
        expect(projectMismatch.reason).toBe("target_unavailable");

        const inactiveDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-inactive"),
            lead: leadRef("lead:inactive"),
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_A,
              threadId: inactiveRemoteThread,
            },
          }),
        );
        expect(inactiveDenied.reason).toBe("target_unavailable");

        unreachableEnv = REMOTE_ENV;
        const unreachableDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-unreachable"),
            lead: leadRef("lead:unreachable"),
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_A,
              threadId: narrowRemoteLeadThread,
            },
          }),
        );
        expect(unreachableDenied.reason).toBe("target_unavailable");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "allows an authorized controller with caller mode ceilings to retire, rotate away from, or detach a remote lead after link removal, expiry, disable, or read-only downgrade",
    () => {
      let changedBeforeSend = false;
      let changeInFlight = false;
      const linksState = new Map<EnvironmentId, PeerLink>();
      let linksDisabled: string | undefined = undefined;
      const remoteThreads = new Map<
        string,
        {
          readonly projectId: ProjectId;
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        }
      >();

      const makePeerLink = (
        envId: EnvironmentId,
        access: AuthMcpClientAccess,
        expiresAt: DateTime.Utc,
      ): PeerLink => ({
        environmentId: envId,
        label: `Peer ${envId}`,
        urls: ["https://peer.example"],
        access,
        linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
        expiresAt,
        lastReachedAt: null,
        lastError: null,
      });

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "lead-supervision-controller-cleanup" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        get disabled() {
          return linksDisabled;
        },
        get: (envId: EnvironmentId) => Effect.succeed(Option.fromNullishOr(linksState.get(envId))),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (changedBeforeSend) {
              changedBeforeSend = false;
              changeInFlight = true;
              return Effect.fail(
                new PeerMcpClient.PeerLinkChanged({
                  beforeSend: true,
                  code: "capability_denied",
                  message: "Re-paired during inspection",
                }),
              );
            }
            const threadId = input.arguments.threadId as ThreadId;
            const found = remoteThreads.get(`${input.environmentId}:${threadId}`);
            if (changeInFlight) {
              changeInFlight = false;
              linksState.set(REMOTE_ENV, {
                ...linksState.get(REMOTE_ENV)!,
                linkedAt: DateTime.makeUnsafe(10),
              });
              return Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
            }
            if (found === undefined) {
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Peer unreachable",
                }),
              );
            }
            const result: LeadTargetInspectResult = {
              linkAccess: "full-access",
              exists: true,
              active: true,
              projectId: found.projectId,
              runtimeMode: found.runtimeMode,
              interactionMode: found.interactionMode,
            };
            return Effect.succeed(result as never);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layer = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));

      return Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const now = yield* DateTime.now;
        const future = DateTime.add(now, { hours: 24 });
        const past = DateTime.subtract(now, { hours: 1 });

        const controllerOpts = {
          callerMaxRuntimeMode: "auto" as const,
          callerMaxInteractionMode: "default" as const,
          callerNamespace: "client:external-controller",
        };
        const fullControllerOpts = {
          callerMaxRuntimeMode: "full-access" as const,
          callerMaxInteractionMode: "default" as const,
          callerNamespace: "client:full-controller",
        };

        const localReplacement = ThreadId.make("thread:local-replacement");
        const localWorker1 = ThreadId.make("thread:cleanup-worker-1");
        const localWorker2 = ThreadId.make("thread:cleanup-worker-2");
        yield* createThread(localReplacement, { runtimeMode: "auto", interactionMode: "default" });
        yield* createThread(localWorker1, { runtimeMode: "auto", interactionMode: "default" });
        yield* createThread(localWorker2, { runtimeMode: "auto", interactionMode: "default" });

        const remoteT1 = ThreadId.make("thread:remote-cleanup-1");
        const remoteT2 = ThreadId.make("thread:remote-cleanup-2");
        const remoteT3 = ThreadId.make("thread:remote-cleanup-3");
        const remoteT4 = ThreadId.make("thread:remote-cleanup-4");
        for (const tid of [remoteT1, remoteT2, remoteT3, remoteT4]) {
          remoteThreads.set(`${REMOTE_ENV}:${tid}`, {
            projectId: PROJECT_A,
            runtimeMode: "full-access",
            interactionMode: "default",
          });
        }
        linksState.set(REMOTE_ENV, makePeerLink(REMOTE_ENV, "full-access", future));

        const leadRemoved = leadRef("lead:link-removed");
        const leadExpired = leadRef("lead:link-expired");
        const leadReadOnly = leadRef("lead:link-readonly");
        const leadDisabled = leadRef("lead:link-disabled");
        for (const [idx, [lead, tid]] of (
          [
            [leadRemoved, remoteT1],
            [leadExpired, remoteT2],
            [leadReadOnly, remoteT3],
            [leadDisabled, remoteT4],
          ] as const
        ).entries()) {
          yield* supervision.dispatch(
            {
              type: "lead.bind",
              commandId: CommandId.make(`cmd:cleanup-init-${idx}`),
              lead,
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: { environmentId: REMOTE_ENV, projectId: PROJECT_A, threadId: tid },
            },
            fullControllerOpts,
          );
        }
        yield* supervision.dispatch(
          reparentCmd("cmd:cleanup-adopt-1", workerSubject(localWorker1), null, 0, leadRemoved),
          fullControllerOpts,
        );
        yield* supervision.dispatch(
          reparentCmd("cmd:cleanup-adopt-2", workerSubject(localWorker2), null, 0, leadReadOnly),
          fullControllerOpts,
        );

        changedBeforeSend = true;
        const liveDenied = yield* Effect.flip(
          supervision.dispatch(
            {
              type: "lead.retire",
              commandId: CommandId.make("cmd:live-retire-denied"),
              lead: leadRemoved,
              expectedGeneration: PositiveInt.make(1),
            },
            controllerOpts,
          ),
        );
        expect(liveDenied.reason).toBe("capability_denied");

        remoteThreads.delete(`${REMOTE_ENV}:${remoteT1}`);
        const detach = reparentCmd("offline", workerSubject(localWorker1), leadRemoved, 1, null);
        const denied = yield* Effect.flip(supervision.dispatch(detach, controllerOpts));
        expect(denied.reason).toBe("target_unavailable");
        linksState.delete(REMOTE_ENV);
        yield* supervision.dispatch(
          reparentCmd("cmd:detach-after-unlink", workerSubject(localWorker1), leadRemoved, 1, null),
          controllerOpts,
        );
        yield* supervision.dispatch(
          {
            type: "lead.retire",
            commandId: CommandId.make("cmd:retire-after-unlink"),
            lead: leadRemoved,
            expectedGeneration: PositiveInt.make(1),
          },
          controllerOpts,
        );
        expect(yield* supervision.getActiveBinding(leadRemoved)).toBeNull();

        const newBindUnlinked = yield* Effect.flip(
          supervision.dispatch(
            {
              type: "lead.bind",
              commandId: CommandId.make("cmd:new-bind-unlinked"),
              lead: leadRef("lead:fresh-unlinked"),
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: { environmentId: REMOTE_ENV, projectId: PROJECT_A, threadId: remoteT1 },
            },
            fullControllerOpts,
          ),
        );
        expect(newBindUnlinked.reason).toBe("target_unavailable");

        linksState.set(REMOTE_ENV, makePeerLink(REMOTE_ENV, "full-access", past));
        const rotated = yield* supervision.dispatch(
          {
            type: "lead.bind",
            commandId: CommandId.make("cmd:rotate-from-expired"),
            lead: leadExpired,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_ENV, threadId: remoteT2 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localReplacement },
          },
          controllerOpts,
        );
        expect(rotated.binding?.generation).toBe(2);
        expect(rotated.binding?.target.threadId).toBe(localReplacement);

        linksState.set(REMOTE_ENV, makePeerLink(REMOTE_ENV, "read-only", future));
        yield* supervision.dispatch(
          reparentCmd(
            "cmd:detach-after-readonly",
            workerSubject(localWorker2),
            leadReadOnly,
            1,
            null,
          ),
          controllerOpts,
        );
        yield* supervision.dispatch(
          {
            type: "lead.retire",
            commandId: CommandId.make("cmd:retire-after-readonly"),
            lead: leadReadOnly,
            expectedGeneration: PositiveInt.make(1),
          },
          controllerOpts,
        );
        const newBindReadOnly = yield* Effect.flip(
          supervision.dispatch(
            {
              type: "lead.bind",
              commandId: CommandId.make("cmd:new-bind-readonly"),
              lead: leadRef("lead:fresh-readonly"),
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: { environmentId: REMOTE_ENV, projectId: PROJECT_A, threadId: remoteT3 },
            },
            fullControllerOpts,
          ),
        );
        expect(newBindReadOnly.reason).toBe("capability_denied");

        linksState.set(REMOTE_ENV, makePeerLink(REMOTE_ENV, "full-access", future));
        linksDisabled = "Managed policy turned linked environments off.";
        yield* supervision.dispatch(
          {
            type: "lead.retire",
            commandId: CommandId.make("cmd:retire-after-disabled"),
            lead: leadDisabled,
            expectedGeneration: PositiveInt.make(1),
          },
          controllerOpts,
        );
        expect(yield* supervision.getActiveBinding(leadDisabled)).toBeNull();
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "persists pending revalidation when remote inspection is unavailable, rejects remote child lead adoption, and inspects remote peers outside the global lock with bounded timeout",
    () => {
      const linksState = new Map<EnvironmentId, PeerLink>();
      let remoteReachable = true;
      let remoteRuntimeMode: RuntimeMode = "auto";
      let stallRemoteInspect: Deferred.Deferred<void> | null = null;
      let inspectStarted: Deferred.Deferred<void> | null = null;

      const makePeerLink = (
        envId: EnvironmentId,
        access: AuthMcpClientAccess,
        expiresAt: DateTime.Utc,
      ): PeerLink => ({
        environmentId: envId,
        label: `Peer ${envId}`,
        urls: ["https://peer.example"],
        access,
        linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
        expiresAt,
        lastReachedAt: null,
        lastError: null,
      });

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "lead-supervision-r1-fixes" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) => Effect.succeed(Option.fromNullishOr(linksState.get(envId))),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: () =>
            Effect.gen(function* () {
              if (inspectStarted !== null) {
                yield* Deferred.succeed(inspectStarted, undefined);
              }
              if (stallRemoteInspect !== null) {
                yield* Deferred.await(stallRemoteInspect);
              }
              if (!remoteReachable) {
                return yield* PeerMcpClient.PeerTransportFailure.from({
                  kind: "unreachable",
                  label: "Remote",
                  urls: ["https://peer.example"],
                });
              }
              const result: LeadTargetInspectResult = {
                linkAccess: "full-access",
                exists: true,
                active: true,
                projectId: PROJECT_A,
                runtimeMode: remoteRuntimeMode,
                interactionMode: "default",
              };
              return result as never;
            }),
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layer = LeadSupervision.layer.pipe(
        Layer.provideMerge(layerBase),
        Layer.provide(
          Layer.succeed(LeadSupervision.LeadSupervisionRemoteInspectTimeout, Duration.millis(50)),
        ),
      );

      return Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const engine = yield* Orchestrator.OrchestratorV2;
        const future = DateTime.add(yield* DateTime.now, { hours: 24 });
        linksState.set(REMOTE_ENV, makePeerLink(REMOTE_ENV, "full-access", future));

        const localPmThread = ThreadId.make("thread:r1-local-pm");
        const localChildLeadThread = ThreadId.make("thread:r1-local-child-lead");
        const localOtherThread = ThreadId.make("thread:r1-local-other");
        const localWorker = ThreadId.make("thread:r1-local-worker");
        yield* createThread(localPmThread, { runtimeMode: "full-access" });
        yield* createThread(localChildLeadThread, { runtimeMode: "auto" });
        yield* createThread(localOtherThread, { runtimeMode: "auto" });
        yield* createThread(localWorker, { runtimeMode: "auto" });

        const pm = leadRef("lead:r1-pm");
        const remoteChildLead = leadRef("lead:r1-remote-child");
        const localChildLead = leadRef("lead:r1-local-child");
        yield* supervision.dispatch(bindCmd("cmd:r1-bind-pm", pm, "pm", localPmThread));
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:r1-bind-remote-child"),
          lead: remoteChildLead,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: {
            environmentId: REMOTE_ENV,
            projectId: PROJECT_A,
            threadId: ThreadId.make("thread:remote-child-1"),
          },
        });
        const adoptRemoteChildErr = yield* Effect.flip(
          supervision.dispatch(
            reparentCmd(
              "cmd:r1-adopt-remote-child-denied",
              { kind: "lead", lead: remoteChildLead },
              null,
              0,
              pm,
            ),
          ),
        );
        expect(adoptRemoteChildErr.reason).toBe("target_unavailable");

        yield* supervision.dispatch(
          bindCmd("cmd:r1-bind-local-child", localChildLead, "lead", localChildLeadThread),
        );
        yield* supervision.dispatch(
          reparentCmd(
            "cmd:r1-adopt-local-child",
            { kind: "lead", lead: localChildLead },
            null,
            0,
            pm,
          ),
        );
        const rotateChildToRemoteErr = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-rotate-child-remote-denied"),
            lead: localChildLead,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: localChildLeadThread },
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_A,
              threadId: ThreadId.make("thread:remote-child-2"),
            },
          }),
        );
        expect(rotateChildToRemoteErr.reason).toBe("target_unavailable");

        yield* supervision.dispatch(
          reparentCmd(
            "cmd:r1-adopt-worker-under-remote",
            workerSubject(localWorker),
            null,
            0,
            remoteChildLead,
          ),
        );
        remoteReachable = false;
        yield* engine.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("cmd:r1-promote-worker"),
          threadId: localWorker,
          runtimeMode: "full-access",
        });
        yield* supervision.revalidateThreadModes(localWorker);
        const pendingEdge = yield* supervision.getEdgeForSubject(workerSubject(localWorker));
        expect(pendingEdge?.parent).toEqual(remoteChildLead);
        expect(pendingEdge?.revalidationPending).toBe(true);

        remoteReachable = true;
        remoteRuntimeMode = "auto";
        const detached = yield* supervision.revalidateThreadModes(localWorker);
        expect(detached).toHaveLength(1);
        const afterDetach = yield* supervision.getEdgeForSubject(workerSubject(localWorker));
        expect(afterDetach?.parent).toBeNull();
        expect(afterDetach?.revalidationPending).toBeUndefined();

        stallRemoteInspect = yield* Deferred.make<void>();
        inspectStarted = yield* Deferred.make<void>();
        const remoteBindFiber = yield* Effect.forkChild(
          Effect.flip(
            supervision.dispatch({
              type: "lead.bind",
              commandId: CommandId.make("cmd:r1-stalled-remote-bind"),
              lead: leadRef("lead:r1-stalled"),
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: {
                environmentId: REMOTE_ENV,
                projectId: PROJECT_A,
                threadId: ThreadId.make("thread:remote-stalled"),
              },
            }),
          ),
        );
        yield* Deferred.await(inspectStarted);

        const concurrentLocal = yield* supervision.dispatch(
          bindCmd(
            "cmd:r1-concurrent-local",
            leadRef("lead:r1-concurrent"),
            "lead",
            localOtherThread,
          ),
        );
        expect(concurrentLocal.binding?.target.threadId).toBe(localOtherThread);

        yield* TestClock.adjust(Duration.millis(100));
        const timedOutErr = yield* Fiber.join(remoteBindFiber);
        expect(timedOutErr.reason).toBe("target_unavailable");
        expect(timedOutErr.detail).toContain("timed out");
        stallRemoteInspect = null;
        inspectStarted = null;
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "validates remote target projectId consistently on active parent inspection while preserving cleanup for moved remote bindings",
    () => {
      let remoteProjectId: ProjectId = PROJECT_A;
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "lead-supervision-remote-project-move" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) =>
          Effect.succeed(
            envId === REMOTE_ENV
              ? Option.some({
                  environmentId: REMOTE_ENV,
                  label: "Remote Moved",
                  urls: ["https://remote-moved.example"],
                  access: "full-access" as AuthMcpClientAccess,
                  linkedAt: DateTime.makeUnsafe("2026-12-30T00:00:00.000Z"),
                  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
                  lastReachedAt: null,
                  lastError: null,
                } satisfies PeerLink)
              : Option.none(),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (input.tool === "t3_lead_target_inspect") {
              const result: LeadTargetInspectResult = {
                linkAccess: "full-access",
                exists: true,
                active: true,
                projectId: remoteProjectId,
                runtimeMode: "full-access",
                interactionMode: "default",
              };
              return Effect.succeed(result as never);
            }
            return Effect.die(`Unexpected peer tool ${input.tool}`);
          },
        }),
      );
      const layer = LeadSupervision.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            layerIdentity,
            layerProjection,
            layerHarness,
            layerPeerLinks,
            layerPeerMcp,
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      return Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const worker1 = ThreadId.make("thread:proj-move-w1");
        const worker2 = ThreadId.make("thread:proj-move-w2");
        const localReplacement = ThreadId.make("thread:proj-move-local");
        yield* createThread(worker1, { runtimeMode: "auto" });
        yield* createThread(worker2, { runtimeMode: "auto" });
        yield* createThread(localReplacement, { runtimeMode: "full-access" });

        const remoteLead = leadRef("lead:remote-proj-moved");
        const remoteThread = ThreadId.make("thread:remote-proj-t1");
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:pm-bind-1"),
          lead: remoteLead,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: REMOTE_ENV, projectId: PROJECT_A, threadId: remoteThread },
        });
        yield* supervision.dispatch(
          reparentCmd("cmd:pm-adopt-1", workerSubject(worker1), null, 0, remoteLead),
        );

        remoteProjectId = PROJECT_B;

        const adoptMovedErr = yield* Effect.flip(
          supervision.dispatch(
            reparentCmd("cmd:pm-adopt-2", workerSubject(worker2), null, 0, remoteLead),
          ),
        );
        expect(adoptMovedErr.reason).toBe("target_unavailable");
        expect(adoptMovedErr.detail).toContain("projectId");

        const detached = yield* supervision.dispatch(
          reparentCmd("cmd:pm-detach-1", workerSubject(worker1), remoteLead, 1, null),
          { callerMaxRuntimeMode: "full-access", callerMaxInteractionMode: "default" },
        );
        expect(detached.edge?.parent).toBeNull();

        const rotatedAway = yield* supervision.dispatch(
          {
            type: "lead.bind",
            commandId: CommandId.make("cmd:pm-rotate-local"),
            lead: remoteLead,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_ENV, threadId: remoteThread },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localReplacement },
          },
          { callerMaxRuntimeMode: "full-access", callerMaxInteractionMode: "default" },
        );
        expect(rotatedAway.binding?.target.threadId).toBe(localReplacement);
      }).pipe(Effect.provide(layer));
    },
  );

  const makePeerTestLayer = () => {
    const peer = {
      access: "full-access" as AuthMcpClientAccess,
      linkedAt: DateTime.makeUnsafe("2026-12-30T00:00:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
      inspect: (): Effect.Effect<LeadTargetInspectResult, OrchestratorMcpFailure> =>
        Effect.succeed({
          linkAccess: "full-access",
          exists: true,
          active: true,
          projectId: PROJECT_A,
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
    };
    const layer = makeTestLayer().pipe(
      Layer.provide(
        Layer.succeed(PeerLinks.PeerLinks, {
          disabled: undefined,
          get: (envId: EnvironmentId) =>
            Effect.succeed(
              envId === REMOTE_ENV
                ? Option.some({
                    environmentId: REMOTE_ENV,
                    label: "Remote R1",
                    urls: ["https://remote-r1.example"],
                    access: peer.access,
                    linkedAt: peer.linkedAt,
                    expiresAt: peer.expiresAt,
                    lastReachedAt: null,
                    lastError: null,
                  } satisfies PeerLink)
                : Option.none(),
            ),
        } as unknown as PeerLinks.PeerLinks["Service"]),
      ),
      Layer.provide(
        Layer.succeed(
          PeerMcpClient.PeerMcpClient,
          PeerMcpClient.PeerMcpClient.of({
            call: (input) => {
              if (input.tool === "t3_lead_target_inspect") {
                return peer.inspect() as never;
              }
              return Effect.die(`Unexpected peer tool ${input.tool}`);
            },
          }),
        ),
      ),
      Layer.provide(
        Layer.succeed(LeadSupervision.LeadSupervisionRemoteInspectTimeout, Duration.millis(50)),
      ),
    );
    return { layer, peer };
  };

  it.effect(
    "finishes both sibling revalidations when an older auto inspection arrives after a parent promotion",
    () => {
      const { layer, peer } = makePeerTestLayer();
      return Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const parent = leadRef("lead:promoted");
        const first = ThreadId.make("thread:first");
        const second = ThreadId.make("thread:second");
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("bind-promoted"),
          lead: parent,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: {
            environmentId: REMOTE_ENV,
            projectId: PROJECT_A,
            threadId: ThreadId.make("thread:remote"),
          },
        });
        for (const child of [first, second]) {
          yield* createThread(child, { runtimeMode: "full-access" });
          yield* supervision.dispatch(
            reparentCmd(`adopt-${child}`, workerSubject(child), null, 0, parent),
          );
        }

        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const promoted = peer.inspect;
        peer.inspect = () =>
          Effect.gen(function* () {
            const snapshot = { ...(yield* promoted()), runtimeMode: "auto" as const };
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(resume);
            return snapshot;
          });
        const stalled = yield* Effect.forkChild(supervision.revalidateThreadModes(first));
        yield* Deferred.await(started);
        expect(
          (yield* supervision.getEdgeForSubject(workerSubject(first)))?.revalidationPending,
        ).toBe(true);
        peer.inspect = promoted;
        expect(yield* supervision.revalidateThreadModes(second)).toHaveLength(0);
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(stalled)).toHaveLength(0);
        for (const child of [first, second]) {
          const edge = yield* supervision.getEdgeForSubject(workerSubject(child));
          expect(edge).toMatchObject({ parent, revision: 1 });
          expect(edge?.revalidationPending).toBeUndefined();
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "rechecks peer link access/identity under lock before commit, keeps startup remote inspection off critical path, retains pending revalidation on peer auth failures, and detaches local children before remote parent inspection",
    () => {
      const { layer, peer } = makePeerTestLayer();
      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const engine = yield* Orchestrator.OrchestratorV2;

          const live = peer.inspect;
          const inspectStarted = yield* Deferred.make<void>();
          const releaseInspect = yield* Deferred.make<void>();
          peer.inspect = () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(inspectStarted, undefined);
              yield* Deferred.await(releaseInspect);
              return yield* live();
            });
          const bindFiber = yield* Effect.forkChild(
            Effect.flip(
              supervision.dispatch({
                type: "lead.bind",
                commandId: CommandId.make("cmd:r1-f5-bind"),
                lead: leadRef("lead:r1-f5"),
                role: "lead",
                expectedGeneration: null,
                expectedThread: null,
                target: {
                  environmentId: REMOTE_ENV,
                  projectId: PROJECT_A,
                  threadId: ThreadId.make("thread:remote-f5"),
                },
              }),
            ),
          );
          yield* Deferred.await(inspectStarted);
          peer.access = "read-only";
          peer.linkedAt = DateTime.makeUnsafe("2026-12-30T01:00:00.000Z");
          yield* Deferred.succeed(releaseInspect, undefined);
          const linkChangedErr = yield* Fiber.join(bindFiber);
          expect(linkChangedErr.reason).toBe("capability_denied");

          peer.access = "full-access";
          peer.inspect = live;

          const workerF7 = ThreadId.make("thread:r1-f7-worker");
          yield* createThread(workerF7, { runtimeMode: "auto" });
          const leadF7 = leadRef("lead:r1-f7");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-f7-bind"),
            lead: leadF7,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_A,
              threadId: ThreadId.make("thread:remote-f7"),
            },
          });
          yield* supervision.dispatch(
            reparentCmd("cmd:r1-f7-adopt", workerSubject(workerF7), null, 0, leadF7),
          );

          const candidate = ThreadId.make("thread:full-access-candidate");
          yield* createThread(candidate, { runtimeMode: "full-access" });
          peer.inspect = () => {
            const original = live();
            peer.inspect = () =>
              live().pipe(Effect.map((info) => ({ ...info, runtimeMode: "auto" as const })));
            return supervision
              .revalidateThreadModes(workerF7)
              .pipe(Effect.orDie, Effect.andThen(original));
          };
          const adoption = reparentCmd("stale-adoption", workerSubject(candidate), null, 0, leadF7);
          expect((yield* Effect.flip(supervision.dispatch(adoption))).reason).toBe(
            "capability_denied",
          );
          expect(yield* supervision.getEdgeForSubject(workerSubject(candidate))).toBeNull();

          const authFailure = () =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "Temporary peer link auth failure",
              }),
            );
          peer.inspect = authFailure;
          const detachedAuthFail = yield* supervision.revalidateThreadModes(workerF7);
          expect(detachedAuthFail).toHaveLength(0);
          const edgeAfterAuthFail = yield* supervision.getEdgeForSubject(workerSubject(workerF7));
          expect(edgeAfterAuthFail?.parent).toEqual(leadF7);
          expect(edgeAfterAuthFail?.revalidationPending).toBe(true);

          peer.inspect = () =>
            Effect.succeed({
              linkAccess: "full-access",
              exists: true,
              active: true,
              projectId: PROJECT_B,
              runtimeMode: "full-access",
              interactionMode: "default",
            });
          const moved = peer.inspect;
          yield* supervision.revalidateThreadModes(workerF7);
          const edgeAfterProjMismatch = yield* supervision.getEdgeForSubject(
            workerSubject(workerF7),
          );
          expect(edgeAfterProjMismatch?.parent).toEqual(leadF7);
          expect(edgeAfterProjMismatch?.revalidationPending).toBe(true);

          const started = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          peer.inspect = () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(resume);
              return {
                linkAccess: "full-access",
                exists: false,
                active: false,
                projectId: null,
                runtimeMode: null,
                interactionMode: null,
              };
            });
          const stale = yield* Effect.forkChild(supervision.revalidateThreadModes(workerF7));
          yield* Deferred.await(started);
          peer.inspect = live;
          yield* supervision.dispatch(
            reparentCmd("detach-before-response", workerSubject(workerF7), leadF7, 1, null),
          );
          yield* supervision.dispatch(
            reparentCmd("attach-before-response", workerSubject(workerF7), null, 2, leadF7),
          );
          yield* Deferred.succeed(resume, undefined);
          expect(yield* Fiber.join(stale)).toHaveLength(0);
          expect(yield* supervision.getEdgeForSubject(workerSubject(workerF7))).toMatchObject({
            revision: 3,
            parent: leadF7,
          });

          peer.inspect = () =>
            Effect.succeed({
              linkAccess: "full-access",
              exists: false,
              active: false,
              projectId: null,
              runtimeMode: null,
              interactionMode: null,
            });
          const missing = peer.inspect;
          peer.inspect = () => {
            peer.inspect = live;
            return supervision
              .revalidateThreadModes(workerF7)
              .pipe(Effect.orDie, Effect.andThen(missing()));
          };
          expect(yield* supervision.revalidateThreadModes(workerF7)).toHaveLength(0);
          const sibling = ThreadId.make("thread:f7-sibling");
          yield* createThread(sibling, { runtimeMode: "auto" });
          const adopt = reparentCmd("attach-sibling", workerSubject(sibling), null, 0, leadF7);
          peer.inspect = () => {
            peer.inspect = live;
            return supervision.dispatch(adopt).pipe(Effect.orDie, Effect.andThen(missing()));
          };
          expect(yield* supervision.revalidateThreadModes(workerF7)).toHaveLength(0);
          expect(
            (yield* supervision.getEdgeForSubject(workerSubject(workerF7)))?.revalidationPending,
          ).toBeUndefined();
          for (const older of [live, missing]) {
            peer.inspect = () => {
              peer.inspect = moved;
              return supervision
                .revalidateThreadModes(sibling)
                .pipe(Effect.orDie, Effect.andThen(older()));
            };
            expect(yield* supervision.revalidateThreadModes(workerF7)).toHaveLength(0);
            expect(yield* supervision.getEdgeForSubject(workerSubject(workerF7))).toMatchObject({
              parent: leadF7,
              revalidationPending: true,
            });
          }
          peer.inspect = missing;
          const detachedMissing = yield* supervision.revalidateThreadModes(workerF7);
          expect(detachedMissing).toHaveLength(2);
          expect(
            (yield* supervision.getEdgeForSubject(workerSubject(workerF7)))?.parent,
          ).toBeNull();

          peer.inspect = live;
          const remotePm = leadRef("lead:r1-f10-pm");
          const localChildLead = leadRef("lead:r1-f10-child-lead");
          const localChildLeadThread = ThreadId.make("thread:r1-f10-lead");
          const localGrandchildWorker = ThreadId.make("thread:r1-f10-worker");
          yield* createThread(localChildLeadThread, { runtimeMode: "full-access" });
          yield* createThread(localGrandchildWorker, { runtimeMode: "full-access" });
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-f10-bind-pm"),
            lead: remotePm,
            role: "pm",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_A,
              threadId: ThreadId.make("thread:remote-f10-pm"),
            },
          });
          yield* supervision.dispatch(
            bindCmd("cmd:r1-f10-bind-child", localChildLead, "lead", localChildLeadThread),
          );
          yield* supervision.dispatch(
            reparentCmd(
              "cmd:r1-f10-adopt-lead",
              { kind: "lead", lead: localChildLead },
              null,
              0,
              remotePm,
            ),
          );
          yield* supervision.dispatch(
            reparentCmd(
              "cmd:r1-f10-adopt-worker",
              workerSubject(localGrandchildWorker),
              null,
              0,
              localChildLead,
            ),
          );

          const pmInspectStarted = yield* Deferred.make<void>();
          const pmInspectRelease = yield* Deferred.make<void>();
          peer.inspect = () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(pmInspectStarted, undefined);
              yield* Deferred.await(pmInspectRelease);
              return yield* live();
            });
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:r1-f10-downgrade"),
            threadId: localChildLeadThread,
            runtimeMode: "auto",
          });
          const revalFiber = yield* Effect.forkChild(
            supervision.revalidateThreadModes(localChildLeadThread),
          );
          yield* Deferred.await(pmInspectStarted);
          expect(
            (yield* supervision.getEdgeForSubject(workerSubject(localGrandchildWorker)))?.parent,
          ).toBeNull();
          peer.expiresAt = DateTime.add(peer.expiresAt, { hours: 1 });
          yield* Deferred.succeed(pmInspectRelease, undefined);
          const f10Detached = yield* Fiber.join(revalFiber);
          expect(f10Detached).toHaveLength(1);

          const childSubject = { kind: "lead" as const, lead: localChildLead };
          expect(
            (yield* supervision.getEdgeForSubject(childSubject))?.revalidationPending,
          ).toBeUndefined();

          peer.inspect = authFailure;
          yield* supervision.revalidateThreadModes(localChildLeadThread);
          expect((yield* supervision.getEdgeForSubject(childSubject))?.revalidationPending).toBe(
            true,
          );
          peer.inspect = live;
          const replacement = ThreadId.make("thread:rotated-child");
          yield* createThread(replacement);
          yield* supervision.dispatch(
            bindCmd("rotate-child", localChildLead, "lead", replacement, {
              expectedGeneration: 1,
              expectedThread: localChildLeadThread,
            }),
          );
          const rotatedEdge = yield* supervision.getEdgeForSubject(childSubject);
          expect(
            (yield* supervision.snapshot()).bindings.filter(
              (binding) => binding.lead.leadId === localChildLead.leadId,
            ),
          ).toMatchObject([{ generation: 2, state: "active" }]);
          expect(rotatedEdge?.parent).toEqual(remotePm);
          expect(rotatedEdge?.revalidationPending).toBeUndefined();

          const another = ThreadId.make("thread:startup-sibling");
          yield* createThread(another, { runtimeMode: "auto" });
          yield* supervision.dispatch(
            reparentCmd("startup-sibling", workerSubject(another), null, 0, remotePm),
          );
          const activate = yield* Deferred.make<void>();
          const inspected = yield* Deferred.make<void>();
          let startupInspectCalls = 0;
          peer.inspect = () => {
            startupInspectCalls += 1;
            return Deferred.succeed(inspected, undefined).pipe(
              Effect.as({
                linkAccess: "full-access" as const,
                exists: true,
                active: true,
                projectId: PROJECT_A,
                runtimeMode: "full-access" as const,
                interactionMode: "default" as const,
              }),
            );
          };
          yield* supervision
            .start()
            .pipe(Effect.provideService(ServerActivation, Deferred.await(activate)));
          expect(startupInspectCalls).toBe(0);
          expect(
            (yield* supervision.getEdgeForSubject({ kind: "lead", lead: localChildLead }))
              ?.revalidationPending,
          ).toBe(true);
          yield* Deferred.succeed(activate, undefined);
          yield* Deferred.await(inspected);
          yield* TestClock.adjust(Duration.millis(1));
          expect(startupInspectCalls).toBe(1);
          expect(
            (yield* supervision.getEdgeForSubject(workerSubject(another)))?.revalidationPending,
          ).toBeUndefined();
          peer.inspect = authFailure;
          yield* supervision.revalidateThreadModes(replacement);
          const readEdge = supervision.getEdgeForSubject(childSubject);
          expect((yield* readEdge)?.revalidationPending).toBe(true);
          yield* supervision.dispatch({
            type: "lead.retire",
            commandId: CommandId.make("retire-child"),
            lead: localChildLead,
            expectedGeneration: PositiveInt.make(2),
          });
          expect((yield* readEdge)?.revalidationPending).toBeUndefined();
        }),
      ).pipe(Effect.provide(layer));
    },
  );
});
