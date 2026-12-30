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
import {
  type LeadBindCommand,
  LeadId,
  type LeadRef,
  type LeadRole,
  LeadSupervisionError,
  type SupervisedSubject,
  type SupervisionReparentCommand,
  leadRefKey,
  supervisedSubjectKey,
} from "@t3tools/contracts/leadSupervision";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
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

const makeTestLayer = (options?: {
  readonly remoteTargetVerifier?: LeadSupervision.RemoteTargetVerifier;
  readonly remoteMarkerSync?: LeadSupervision.RemoteMarkerSync;
  readonly peerMcpClient?: PeerMcpClient.PeerMcpClient["Service"];
}) => {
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
  const layerRemoteDeps = Layer.mergeAll(
    options?.remoteTargetVerifier === undefined
      ? Layer.empty
      : Layer.succeed(
          LeadSupervision.LeadSupervisionRemoteTargetVerifier,
          options.remoteTargetVerifier,
        ),
    options?.remoteMarkerSync === undefined
      ? Layer.empty
      : Layer.succeed(LeadSupervision.LeadSupervisionRemoteMarkerSync, options.remoteMarkerSync),
    options?.peerMcpClient === undefined
      ? Layer.empty
      : Layer.succeed(PeerMcpClient.PeerMcpClient, options.peerMcpClient),
  );
  return LeadSupervision.layer.pipe(Layer.provide(layerRemoteDeps), Layer.provideMerge(layerBase));
};

const createThread = (
  threadId: ThreadId,
  options?: {
    readonly projectId?: ProjectId;
    readonly runtimeMode?: RuntimeMode;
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
      interactionMode: "default",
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
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("enforces remote target verification checks when verifier is provided", () =>
    Effect.gen(function* () {
      const supervision = yield* LeadSupervision.LeadSupervision;
      const localLeadThread = ThreadId.make("thread:rv-local-lead");
      yield* createThread(localLeadThread, { runtimeMode: "auto-accept-edits" });
      const localLead = leadRef("lead:rv-local");
      yield* supervision.dispatch(bindCmd("cmd:rv-bind", localLead, "lead", localLeadThread));

      for (const [id, threadId, expectedReason] of [
        ["cmd:rv-mismatch", "thread:remote-mismatch", "target_unavailable"],
        ["cmd:rv-native", "thread:remote-native", "target_unavailable"],
        ["cmd:rv-escalated", "thread:remote-full", "capability_denied"],
      ] as const) {
        expect(
          (yield* Effect.flip(
            supervision.dispatch(
              reparentCmd(
                id,
                workerSubject(ThreadId.make(threadId), PROJECT_B, REMOTE_ENV),
                null,
                0,
                localLead,
              ),
            ),
          )).reason,
        ).toBe(expectedReason);
      }

      expect(
        (yield* Effect.flip(
          supervision.dispatch(
            reparentCmd(
              "cmd:rv-ok",
              workerSubject(ThreadId.make("thread:remote-auto"), PROJECT_B, REMOTE_ENV),
              null,
              0,
              localLead,
            ),
          ),
        )).reason,
      ).toBe("target_unavailable");
    }).pipe(
      Effect.provide(
        makeTestLayer({
          remoteTargetVerifier: (target) => {
            if (target.threadId === ThreadId.make("thread:remote-mismatch")) {
              return Effect.succeed({ projectId: PROJECT_A, runtimeMode: "auto-accept-edits" });
            }
            if (target.threadId === ThreadId.make("thread:remote-native")) {
              return Effect.succeed({
                projectId: PROJECT_B,
                runtimeMode: "auto-accept-edits",
                isNativeSubagent: true,
              });
            }
            if (target.threadId === ThreadId.make("thread:remote-full")) {
              return Effect.succeed({ projectId: PROJECT_B, runtimeMode: "full-access" });
            }
            return Effect.succeed({ projectId: PROJECT_B, runtimeMode: "auto-accept-edits" });
          },
        }),
      ),
    ),
  );

  it.effect(
    "enforces local-only lead.bind, remote marker sync fail-closed/clear, colon cache key separation, and canonical/archived/movedTo/provenance checks",
    () =>
      Effect.gen(function* () {
        const syncedMarkers: Array<{ readonly threadId: string; readonly managed: boolean }> = [];
        let rejectMarker = false;
        const layer = makeTestLayer({
          remoteMarkerSync: (req) => {
            if (rejectMarker) {
              return Effect.fail(
                new LeadSupervisionError({
                  reason: "target_unavailable",
                  detail: TrimmedNonEmptyString.make("peer rejected marker"),
                }),
              );
            }
            syncedMarkers.push({ threadId: req.marker.threadId, managed: req.marker.managed });
            return Effect.succeed(req.marker.managed);
          },
          peerMcpClient: {
            call: (input) => {
              const tid = String(input.arguments.threadId);
              if (tid === "thread:alias") {
                return Effect.succeed({
                  thread: {
                    threadId: ThreadId.make("thread:canonical-other"),
                    projectId: PROJECT_B,
                    runtimeMode: "auto-accept-edits",
                    creationSource: "web",
                    relationshipToParent: null,
                    archived: false,
                  },
                } as never);
              }
              if (tid === "thread:archived") {
                return Effect.succeed({
                  thread: {
                    threadId: ThreadId.make("thread:archived"),
                    projectId: PROJECT_B,
                    runtimeMode: "auto-accept-edits",
                    creationSource: "web",
                    relationshipToParent: null,
                    archived: true,
                  },
                } as never);
              }
              if (tid === "thread:moved") {
                return Effect.succeed({
                  thread: {
                    threadId: ThreadId.make("thread:moved"),
                    projectId: PROJECT_B,
                    runtimeMode: "auto-accept-edits",
                    creationSource: "web",
                    relationshipToParent: null,
                    archived: false,
                    movedTo: {
                      environmentId: HOME_ENV,
                      label: "Home",
                      threadId: ThreadId.make("thread:dest"),
                    },
                  },
                } as never);
              }
              if (tid === "thread:no-provenance") {
                return Effect.succeed({
                  thread: {
                    threadId: ThreadId.make("thread:no-provenance"),
                    projectId: PROJECT_B,
                    runtimeMode: "auto-accept-edits",
                    archived: false,
                  },
                } as never);
              }
              // Colon-collision check: (REMOTE_ENV, "p:x", "y") is auto-accept-edits, (REMOTE_ENV, "p", "x:y") is full-access.
              if (tid === "y") {
                return Effect.succeed({
                  thread: {
                    threadId: ThreadId.make("y"),
                    projectId: ProjectId.make("p:x"),
                    runtimeMode: "auto-accept-edits",
                    creationSource: "web",
                    relationshipToParent: null,
                    archived: false,
                  },
                } as never);
              }
              if (tid === "x:y") {
                return Effect.succeed({
                  thread: {
                    threadId: ThreadId.make("x:y"),
                    projectId: ProjectId.make("p"),
                    runtimeMode: "full-access",
                    creationSource: "web",
                    relationshipToParent: null,
                    archived: false,
                  },
                } as never);
              }
              return Effect.succeed({
                thread: {
                  threadId: ThreadId.make(tid),
                  projectId: PROJECT_B,
                  runtimeMode: "auto-accept-edits",
                  creationSource: "web",
                  relationshipToParent: null,
                  archived: false,
                },
              } as never);
            },
          },
        });

        yield* Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const localLeadThread = ThreadId.make("thread:r1-local-lead");
          yield* createThread(localLeadThread, { runtimeMode: "auto-accept-edits" });
          const localLead = leadRef("lead:r1-local");

          // Remote lead.bind rejected (leads must target local environment).
          expect(
            (yield* Effect.flip(
              supervision.dispatch({
                type: "lead.bind",
                commandId: CommandId.make("cmd:r1-remote-lead-denied"),
                lead: localLead,
                role: "lead",
                expectedGeneration: null,
                expectedThread: null,
                target: {
                  environmentId: REMOTE_ENV,
                  projectId: PROJECT_B,
                  threadId: ThreadId.make("thread:remote-lead"),
                },
              }),
            )).reason,
          ).toBe("target_unavailable");

          yield* supervision.dispatch(
            bindCmd("cmd:r1-bind-local", localLead, "lead", localLeadThread),
          );

          // Canonical threadId mismatch, archived, movedTo, and missing provenance all fail closed.
          for (const [cmdId, tid] of [
            ["cmd:r1-alias", "thread:alias"],
            ["cmd:r1-archived", "thread:archived"],
            ["cmd:r1-moved", "thread:moved"],
            ["cmd:r1-no-prov", "thread:no-provenance"],
          ] as const) {
            expect(
              (yield* Effect.flip(
                supervision.dispatch(
                  reparentCmd(
                    cmdId,
                    workerSubject(ThreadId.make(tid), PROJECT_B, REMOTE_ENV),
                    null,
                    0,
                    localLead,
                  ),
                ),
              )).reason,
            ).toBe("target_unavailable");
          }

          // Marker sync rejection fails closed on attach without committing an edge.
          rejectMarker = true;
          expect(
            (yield* Effect.flip(
              supervision.dispatch(
                reparentCmd(
                  "cmd:r1-marker-fail",
                  workerSubject(ThreadId.make("thread:remote-ok"), PROJECT_B, REMOTE_ENV),
                  null,
                  0,
                  localLead,
                ),
              ),
            )).reason,
          ).toBe("target_unavailable");
          expect(
            yield* supervision.getEdgeForSubject(
              workerSubject(ThreadId.make("thread:remote-ok"), PROJECT_B, REMOTE_ENV),
            ),
          ).toBeNull();
          rejectMarker = false;

          // Colon-ambiguous cache keys ("p:x"+"y" vs "p"+"x:y") stay distinct.
          const okY = yield* supervision.dispatch(
            reparentCmd(
              "cmd:r1-colon-y",
              workerSubject(ThreadId.make("y"), ProjectId.make("p:x"), REMOTE_ENV),
              null,
              0,
              localLead,
            ),
          );
          expect(okY.edge?.parent).toEqual(localLead);
          expect(
            (yield* Effect.flip(
              supervision.dispatch(
                reparentCmd(
                  "cmd:r1-colon-xy",
                  workerSubject(ThreadId.make("x:y"), ProjectId.make("p"), REMOTE_ENV),
                  null,
                  0,
                  localLead,
                ),
              ),
            )).reason,
          ).toBe("capability_denied");

          // Detach clears the remote managed marker on peer.
          yield* supervision.dispatch(
            reparentCmd(
              "cmd:r1-colon-y-detach",
              workerSubject(ThreadId.make("y"), ProjectId.make("p:x"), REMOTE_ENV),
              localLead,
              1,
              null,
            ),
          );
          expect(syncedMarkers).toEqual([
            { threadId: "y", managed: true },
            { threadId: "y", managed: false },
          ]);

          // Unpaired Unicode surrogates in EnvironmentId/ThreadId never throw URIError in key derivation.
          const surrogateEnv = EnvironmentId.make("env:\uD800bad");
          expect(
            leadRefKey({ homeEnvironmentId: surrogateEnv, leadId: localLead.leadId }),
          ).toContain("lead");
          expect(
            supervisedSubjectKey(
              workerSubject(ThreadId.make("thread:\uD800bad"), PROJECT_A, surrogateEnv),
            ),
          ).toContain("worker");
        }).pipe(Effect.provide(layer));
      }),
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

          // 4. Startup reconciliation cleans up deleted lead, archived worker, and stale remote markers missed before start().
          const missedLeadThread = ThreadId.make("thread:r1-missed-lead");
          const missedWorkerThread = ThreadId.make("thread:r1-missed-worker");
          const missedMarkedThread = ThreadId.make("thread:r1-missed-marked");
          yield* createThread(missedLeadThread);
          yield* createThread(missedWorkerThread);
          yield* createThread(missedMarkedThread);
          const missedLead = leadRef("lead:r1-missed");
          yield* supervision.dispatch(
            bindCmd("cmd:r1-missed-bind", missedLead, "lead", missedLeadThread),
          );
          yield* supervision.dispatch(
            reparentCmd("cmd:r1-missed-adopt", workerSubject(missedWorkerThread), null, 0, lead2),
          );
          yield* supervision.syncRemoteManagedMarker(
            {
              threadId: missedMarkedThread,
              projectId: PROJECT_A,
              supervisorEnvironmentId: REMOTE_ENV,
              supervisorLeadId: LeadId.make("lead:remote-sup"),
              managed: true,
            },
            { linkSessionId: "link-1" },
          );
          expect(
            yield* supervision.isManagedThread({
              environmentId: HOME_ENV,
              threadId: missedMarkedThread,
            }),
          ).toBe(true);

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
          yield* engine.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("cmd:r1-del-missed-marked"),
            threadId: missedMarkedThread,
          });

          yield* supervision.start();
          expect(yield* supervision.getActiveBinding(missedLead)).toBeNull();
          const reconciledWorkerEdge = yield* supervision.getEdgeForSubject(
            workerSubject(missedWorkerThread),
          );
          expect(reconciledWorkerEdge?.parent).toBeNull();
          expect(reconciledWorkerEdge?.previousParent).toEqual(lead2);
          expect(reconciledWorkerEdge?.revision).toBe(2);
          expect(
            yield* supervision.isManagedThread({
              environmentId: HOME_ENV,
              threadId: missedMarkedThread,
            }),
          ).toBe(false);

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
});
