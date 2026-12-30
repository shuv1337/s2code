import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { PROJECT_ASSIGNMENT_THREAD_PREFIX } from "@t3tools/contracts/environment";
import {
  LeadId,
  type LeadRef,
  type SupervisedSubject,
  supervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as McpSchema from "effect/ai/McpSchema";

import {
  bootTwoHostFixture,
  CODEX_DRIVER,
  CODEX_INSTANCE_ID,
  DEFAULT_MODEL_SELECTION,
  extractCallToolJson,
  type HeldTurnHandle,
  HOST_A_ENV,
  HOST_B_ENV,
  HOST_B_LEAD_G1_THREAD_ID,
  HOST_B_LEAD_G2_THREAD_ID,
  HOST_B_LEAD_REF,
  HOST_B_SUBLEAD_REF,
  HOST_B_SUBLEAD_THREAD_ID,
  HOST_B_UNFENCED_USER_THREAD_ID,
  makePullRequestLink,
  PM_THREAD_ID,
  PROJECT_A_ID,
  PROJECT_B_ID,
  PROJECT_C_ID,
  SHARED_REQUEST_ID,
  SHARED_WORKER_THREAD_ID,
} from "../testkit/TwoHostSupervision.ts";

const layerTwoHostEnv = Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer);

const provideTwoHostServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(effect).pipe(Effect.provide(layerTwoHostEnv));

const toolResultText = (result: McpSchema.CallToolResult): string =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

describe("Spec: Two-Host Lead Supervision Acceptance", () => {
  it.effect(
    "1. enforces access ceilings, linkOrigin fencing, explicit managed cross-host destinations, and fails closed on revoked peer links",
    () =>
      provideTwoHostServices(
        Effect.gen(function* () {
          const { hostA, hostB, hostBPeer } = yield* bootTwoHostFixture({
            linkAccess: "approval-required",
          });

          // Start an active turn on Host A PM so it can delegate across the real loopback OAuth link.
          yield* hostA.startActiveTurn({
            threadId: PM_THREAD_ID,
            text: "Coordinate Host B research and isolated writer tasks.",
            hold: true,
          });
          const pmScope = hostA.makeThreadScope(PM_THREAD_ID);
          const hostARt = yield* hostA.runtime();

          // 1a. Managed thread (PM P) delegating cross-host without explicit target.projectId fails closed.
          const missingProject = yield* Effect.flip(
            hostARt.mcpService.delegateTask(pmScope, {
              task: "Attempt implicit repo matching across hosts.",
              target: {
                environmentId: HOST_B_ENV,
                providerInstanceId: CODEX_INSTANCE_ID,
                model: DEFAULT_MODEL_SELECTION.model,
              },
              isolation: "shared",
              mode: "async",
            }),
          );
          expect(missingProject.code).toBe("target_required");

          // 1b. Nonexistent/mismatched target.projectId on Host B fails closed.
          const wrongProject = yield* Effect.flip(
            hostARt.mcpService.delegateTask(pmScope, {
              task: "Delegate to nonexistent project.",
              target: {
                environmentId: HOST_B_ENV,
                projectId: ProjectId.make("project:does-not-exist"),
                providerInstanceId: CODEX_INSTANCE_ID,
                model: DEFAULT_MODEL_SELECTION.model,
              },
              isolation: "shared",
              mode: "async",
            }),
          );
          expect(wrongProject.code).toBe("invalid_request");

          // 1c. Escalating to full-access from an approval-required PM / peer link fails closed.
          const escalation = yield* Effect.flip(
            hostARt.mcpService.delegateTask(pmScope, {
              task: "Attempt full-access escalation.",
              runtimeMode: "full-access",
              target: {
                environmentId: HOST_B_ENV,
                projectId: PROJECT_C_ID,
                providerInstanceId: CODEX_INSTANCE_ID,
                model: DEFAULT_MODEL_SELECTION.model,
              },
              isolation: "shared",
              mode: "async",
            }),
          );
          expect(escalation.code).toBe("runtime_mode_escalation_denied");

          // 1d. Valid cross-host delegation to Project B (shared researcher in plan mode) and Project C (isolated worktree writer).
          const researcher = yield* hostARt.mcpService.delegateTask(pmScope, {
            task: "Inspect Project B architecture read-only.",
            interactionMode: "plan",
            isolation: "shared",
            mode: "async",
            clientRequestId: "ce-research-1",
            target: {
              environmentId: HOST_B_ENV,
              projectId: PROJECT_B_ID,
              providerInstanceId: CODEX_INSTANCE_ID,
              model: DEFAULT_MODEL_SELECTION.model,
            },
          });
          assert.isDefined(researcher.remoteChild);
          const writer = yield* hostARt.mcpService.delegateTask(pmScope, {
            task: "Implement patch in Project C isolated worktree.",
            isolation: "worktree",
            mode: "async",
            clientRequestId: "ce-writer-1",
            target: {
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              providerInstanceId: CODEX_INSTANCE_ID,
              model: DEFAULT_MODEL_SELECTION.model,
            },
          });
          assert.isDefined(writer.remoteChild);

          const hostBRt = yield* hostB.runtime();
          yield* hostBRt.worker.drain();

          const researcherShell = yield* hostBRt.threads.getThreadShell(
            researcher.remoteChild.threadId,
          );
          expect(researcherShell?.projectId).toBe(PROJECT_B_ID);
          expect(researcherShell?.runtimeMode).toBe("approval-required");
          expect(researcherShell?.interactionMode).toBe("plan");
          expect(researcherShell?.worktreePath).toBeNull();
          expect(researcherShell?.linkOrigin).toBeDefined();

          const writerShell = yield* hostBRt.threads.getThreadShell(writer.remoteChild.threadId);
          expect(writerShell?.projectId).toBe(PROJECT_C_ID);
          expect(writerShell?.runtimeMode).toBe("approval-required");
          expect(writerShell?.worktreePath).toBeTruthy();
          expect(writerShell?.branch).toBeTruthy();
          expect(writerShell?.linkOrigin).toBeDefined();

          // 1e. linkOrigin fencing blocks mutating unfenced pre-existing Host B user threads over the peer link.
          const unfencedSend = yield* hostA.callTool(
            "t3_thread_send",
            {
              environmentId: HOST_B_ENV,
              threadId: HOST_B_UNFENCED_USER_THREAD_ID,
              message: "Unauthorized cross-host mutation on unfenced thread.",
              clientRequestId: "ce-unfenced-send",
            },
            pmScope,
          );
          expect(unfencedSend.isError).toBe(true);
          const unfencedMessages = (yield* hostBRt.projections.getThreadRecords(
            HOST_B_UNFENCED_USER_THREAD_ID,
            ["messages"],
          )).messages;
          expect(unfencedMessages).toHaveLength(0);

          // 1f. Revoking Host B's linked OAuth session causes subsequent remote calls to fail closed.
          const linkedSessions = yield* hostBPeer.linkedSessions;
          expect(linkedSessions.length).toBeGreaterThan(0);
          for (const session of linkedSessions) {
            yield* hostBPeer.auth.revokeSession(session.sessionId);
          }
          const afterRevoke = yield* Effect.flip(
            hostARt.mcpService.delegateTask(pmScope, {
              task: "Should fail after peer link revocation.",
              isolation: "shared",
              mode: "async",
              clientRequestId: "ce-after-revoke",
              target: {
                environmentId: HOST_B_ENV,
                projectId: PROJECT_B_ID,
                providerInstanceId: CODEX_INSTANCE_ID,
                model: DEFAULT_MODEL_SELECTION.model,
              },
            }),
          );
          expect(afterRevoke._tag).toBe("OrchestratorMcpFailure");

          // Verify zero merges and zero pushes across both hosts.
          expect((yield* hostA.wakeMetrics()).mergeCalls).toBe(0);
          expect((yield* hostA.wakeMetrics()).pushCalls).toBe(0);
          expect((yield* hostB.wakeMetrics()).mergeCalls).toBe(0);
          expect((yield* hostB.wakeMetrics()).pushCalls).toBe(0);
        }),
      ),
  );

  it.effect(
    "2. preserves dispatch idempotency across host restarts, rejects payload conflicts, and isolates identical thread/request IDs across hosts",
    () =>
      provideTwoHostServices(
        Effect.gen(function* () {
          const { hostA, hostB } = yield* bootTwoHostFixture({
            linkAccess: "approval-required",
          });

          yield* hostA.startActiveTurn({
            threadId: PM_THREAD_ID,
            text: "Dispatch idempotent cross-host work.",
            hold: true,
          });
          const pmScope = hostA.makeThreadScope(PM_THREAD_ID);
          const delegateInput = {
            task: "Deterministic idempotent task on Host B.",
            isolation: "shared" as const,
            mode: "async" as const,
            clientRequestId: "idemp-delegate-key",
            target: {
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              providerInstanceId: CODEX_INSTANCE_ID,
              model: DEFAULT_MODEL_SELECTION.model,
            },
          };

          const hostABefore = yield* hostA.runtime();
          const first = yield* hostABefore.mcpService.delegateTask(pmScope, delegateInput);
          const second = yield* hostABefore.mcpService.delegateTask(pmScope, delegateInput);
          assert.isDefined(first.remoteChild);
          expect(second.taskId).toBe(first.taskId);
          expect(second.remoteChild?.threadId).toBe(first.remoteChild.threadId);

          const remoteChildId = first.remoteChild.threadId;
          const hostBBefore = yield* hostB.runtime();
          yield* hostBBefore.worker.drain();
          const runsAfterFirst = (yield* hostBBefore.projections.getThreadRecords(remoteChildId, [
            "runs",
          ])).runs;
          expect(runsAfterFirst).toHaveLength(1);

          // Send an idempotent cross-host follow-up before Host B restart.
          const firstSend = yield* hostA.callTool(
            "t3_thread_send",
            {
              environmentId: HOST_B_ENV,
              threadId: remoteChildId,
              message: "Exact follow-up payload.",
              clientRequestId: "idemp-send-key",
            },
            pmScope,
          );
          expect(firstSend.isError, toolResultText(firstSend)).toBe(false);
          const firstSendJson = extractCallToolJson(firstSend);
          yield* hostBBefore.worker.drain();

          // Restart BOTH Host A and Host B from their independent on-disk statev2.sqlite files!
          const hostAAfter = yield* hostA.restart();
          const hostBAfter = yield* hostB.restart();

          // Replay identical t3_thread_send after restart -> returns same runId, spawns 0 duplicates.
          const replayedSend = yield* hostA.callTool(
            "t3_thread_send",
            {
              environmentId: HOST_B_ENV,
              threadId: remoteChildId,
              message: "Exact follow-up payload.",
              clientRequestId: "idemp-send-key",
            },
            pmScope,
          );
          expect(replayedSend.isError, toolResultText(replayedSend)).toBe(false);
          const replayedSendJson = extractCallToolJson(replayedSend);
          expect(replayedSendJson.runId).toBe(firstSendJson.runId);

          const runsAfterReplay = (yield* hostBAfter.projections.getThreadRecords(remoteChildId, [
            "runs",
          ])).runs;
          expect(runsAfterReplay).toHaveLength(2); // 1 initial launch + 1 follow-up (0 duplicates)

          // Altered payload under the same clientRequestId conflicts!
          const conflictedSend = yield* hostA.callTool(
            "t3_thread_send",
            {
              environmentId: HOST_B_ENV,
              threadId: remoteChildId,
              message: "Mutated payload under same key.",
              clientRequestId: "idemp-send-key",
            },
            pmScope,
          );
          expect(conflictedSend.isError).toBe(true);
          expect(toolResultText(conflictedSend)).toContain("already used");

          // Identical threadId (SHARED_WORKER_THREAD_ID) and requestId (SHARED_REQUEST_ID) on Host A vs Host B remain completely isolated!
          yield* hostA.seedPendingMessageQuestion({
            threadId: SHARED_WORKER_THREAD_ID,
            requestId: SHARED_REQUEST_ID,
            question: "Host A question?",
          });
          yield* hostB.seedPendingMessageQuestion({
            threadId: SHARED_WORKER_THREAD_ID,
            requestId: SHARED_REQUEST_ID,
            question: "Host B question?",
          });
          // Resolve ONLY Host B's SHARED_REQUEST_ID -> Host A's SHARED_REQUEST_ID stays pending!
          yield* hostBAfter.orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("cmd:resolve-host-b-shared-req"),
            threadId: SHARED_WORKER_THREAD_ID,
            requestId: SHARED_REQUEST_ID,
            answers: { choice: "Proceed" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* hostBAfter.worker.drain();

          const hostAReq = (yield* hostAAfter.projections.getThreadRecords(
            SHARED_WORKER_THREAD_ID,
            ["runtimeRequests"],
          )).runtimeRequests.find((r) => r.id === SHARED_REQUEST_ID);
          const hostBReq = (yield* hostBAfter.projections.getThreadRecords(
            SHARED_WORKER_THREAD_ID,
            ["runtimeRequests"],
          )).runtimeRequests.find((r) => r.id === SHARED_REQUEST_ID);
          expect(hostAReq?.status).toBe("pending");
          expect(hostBReq?.status).toBe("resolved");
        }),
      ),
  );

  it.effect(
    "3. enforces 3-tier nesting, reparent CAS, concurrent inverse cycle rejection, and non-destructive retirement preserving adopted workers while cascading disposable spawned children",
    () =>
      provideTwoHostServices(
        Effect.gen(function* () {
          const { hostB, repos } = yield* bootTwoHostFixture();
          const hostBRt = yield* hostB.runtime();

          // Seed a Host B PM root + two extra leads (C, D) for concurrent inverse move CAS.
          const hostBPmThread = ThreadId.make("thread:host-b-pm");
          const leadCThread = ThreadId.make("thread:host-b-lead-c");
          const leadDThread = ThreadId.make("thread:host-b-lead-d");
          yield* hostB.createThread({
            threadId: hostBPmThread,
            projectId: PROJECT_C_ID,
            runtimeMode: "approval-required",
            worktreePath: repos.projectC,
          });
          yield* hostB.createThread({
            threadId: leadCThread,
            projectId: PROJECT_C_ID,
            runtimeMode: "approval-required",
          });
          yield* hostB.createThread({
            threadId: leadDThread,
            projectId: PROJECT_C_ID,
            runtimeMode: "approval-required",
          });

          const hostBPmRef: LeadRef = {
            homeEnvironmentId: HOST_B_ENV,
            leadId: LeadId.make("lead:bot-pm"),
          };
          const leadCRef: LeadRef = {
            homeEnvironmentId: HOST_B_ENV,
            leadId: LeadId.make("lead:bot-c"),
          };
          const leadDRef: LeadRef = {
            homeEnvironmentId: HOST_B_ENV,
            leadId: LeadId.make("lead:bot-d"),
          };
          yield* hostBRt.supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-bot-pm"),
            lead: hostBPmRef,
            role: "pm",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: hostBPmThread,
            },
          });
          yield* hostBRt.supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-bot-c"),
            lead: leadCRef,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: leadCThread,
            },
          });
          yield* hostBRt.supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-bot-d"),
            lead: leadDRef,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: leadDThread,
            },
          });

          const workerBefore = yield* hostBRt.projections.getThread(SHARED_WORKER_THREAD_ID);
          const workerSubject: SupervisedSubject = {
            kind: "worker",
            environmentId: HOST_B_ENV,
            projectId: PROJECT_C_ID,
            threadId: SHARED_WORKER_THREAD_ID,
          };

          // Build valid 3-tier hierarchy: PM -> Lead L -> Sub-Lead N -> Adopted Worker.
          yield* hostBRt.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:3tier-pm-l"),
            child: { kind: "lead", lead: HOST_B_LEAD_REF },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: hostBPmRef,
          });
          yield* hostBRt.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:3tier-l-n"),
            child: { kind: "lead", lead: HOST_B_SUBLEAD_REF },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: HOST_B_LEAD_REF,
          });
          const adopted = yield* hostBRt.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:3tier-n-w"),
            child: workerSubject,
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: HOST_B_SUBLEAD_REF,
          });
          expect(adopted.edge?.revision).toBe(1);

          // Adoption preserves execution lineage, worktreePath, and ThreadGroup.
          const workerAfterAdopt = yield* hostBRt.projections.getThread(SHARED_WORKER_THREAD_ID);
          expect(workerAfterAdopt.lineage).toEqual(workerBefore.lineage);
          expect(workerAfterAdopt.worktreePath).toBe(repos.projectC);
          expect(workerAfterAdopt.group?.id).toBe("grp-release");

          // Reject self-cycle, ancestor cycle, stale expectedRevision, stale expectedParent.
          expect(
            (yield* Effect.flip(
              hostBRt.supervision.dispatch({
                type: "supervision.reparent",
                commandId: CommandId.make("cmd:self-cycle"),
                child: { kind: "lead", lead: HOST_B_SUBLEAD_REF },
                expectedParent: HOST_B_LEAD_REF,
                expectedRevision: NonNegativeInt.make(1),
                parent: HOST_B_SUBLEAD_REF,
              }),
            )).reason,
          ).toBe("cycle");
          expect(
            (yield* Effect.flip(
              hostBRt.supervision.dispatch({
                type: "supervision.reparent",
                commandId: CommandId.make("cmd:ancestor-cycle"),
                child: { kind: "lead", lead: HOST_B_LEAD_REF },
                expectedParent: hostBPmRef,
                expectedRevision: NonNegativeInt.make(1),
                parent: HOST_B_SUBLEAD_REF,
              }),
            )).reason,
          ).toBe("cycle");
          expect(
            (yield* Effect.flip(
              hostBRt.supervision.dispatch({
                type: "supervision.reparent",
                commandId: CommandId.make("cmd:stale-rev"),
                child: workerSubject,
                expectedParent: HOST_B_SUBLEAD_REF,
                expectedRevision: NonNegativeInt.make(0),
                parent: HOST_B_LEAD_REF,
              }),
            )).reason,
          ).toBe("stale_edge");
          expect(
            (yield* Effect.flip(
              hostBRt.supervision.dispatch({
                type: "supervision.reparent",
                commandId: CommandId.make("cmd:stale-parent"),
                child: workerSubject,
                expectedParent: HOST_B_LEAD_REF,
                expectedRevision: NonNegativeInt.make(1),
                parent: null,
              }),
            )).reason,
          ).toBe("stale_edge");

          // Concurrent inverse moves (C -> D vs D -> C): exactly one succeeds, inverse fails with cycle.
          const inverseOutcomes = yield* Effect.all(
            [
              hostBRt.supervision
                .dispatch({
                  type: "supervision.reparent",
                  commandId: CommandId.make("cmd:inv-c-d"),
                  child: { kind: "lead", lead: leadCRef },
                  expectedParent: null,
                  expectedRevision: NonNegativeInt.make(0),
                  parent: leadDRef,
                })
                .pipe(Effect.result),
              hostBRt.supervision
                .dispatch({
                  type: "supervision.reparent",
                  commandId: CommandId.make("cmd:inv-d-c"),
                  child: { kind: "lead", lead: leadDRef },
                  expectedParent: null,
                  expectedRevision: NonNegativeInt.make(0),
                  parent: leadCRef,
                })
                .pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          expect(inverseOutcomes.filter(Result.isSuccess)).toHaveLength(1);
          const inverseFailure = inverseOutcomes.find(Result.isFailure);
          assert.isDefined(inverseFailure);
          expect(inverseFailure.failure.reason).toBe("cycle");

          // Reversible detach -> previousParent tombstone -> undo re-attach.
          const detached = yield* hostBRt.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:detach-worker"),
            child: workerSubject,
            expectedParent: HOST_B_SUBLEAD_REF,
            expectedRevision: NonNegativeInt.make(1),
            parent: null,
          });
          expect(detached.edge?.parent).toBeNull();
          expect(detached.edge?.previousParent).toEqual(HOST_B_SUBLEAD_REF);

          yield* hostBRt.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:reattach-worker"),
            child: workerSubject,
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(2),
            parent: HOST_B_SUBLEAD_REF,
          });

          // Spawn a disposable local subagent under Sub-Lead N alongside the adopted worker.
          yield* hostB.startActiveTurn({
            threadId: HOST_B_SUBLEAD_THREAD_ID,
            text: "Spawn a disposable local worker.",
            hold: true,
          });
          const subLeadScope = hostB.makeThreadScope(HOST_B_SUBLEAD_THREAD_ID);
          const spawned = yield* hostBRt.mcpService.delegateTask(subLeadScope, {
            task: "Disposable local child work.",
            isolation: "shared",
            mode: "async",
            clientRequestId: "spawn-disposable-1",
          });
          const spawnedChildId = spawned.childThreadId;
          assert.isNotNull(spawnedChildId);
          assert.isDefined(spawnedChildId);
          yield* hostBRt.worker.drain();

          // Retire Lead L -> releases direct child Sub-Lead N intact without deleting Sub-Lead N or its adopted worker.
          const retiredL = yield* hostBRt.supervision.dispatch({
            type: "lead.retire",
            commandId: CommandId.make("cmd:retire-lead-l"),
            lead: HOST_B_LEAD_REF,
            expectedGeneration: PositiveInt.make(1),
          });
          expect(retiredL.binding?.state).toBe("retired");
          expect(
            (yield* hostBRt.projections.getThread(HOST_B_SUBLEAD_THREAD_ID)).deletedAt,
          ).toBeNull();
          expect((yield* hostBRt.supervision.getEdgeForSubject(workerSubject))?.parent).toEqual(
            HOST_B_SUBLEAD_REF,
          );

          // Delete Sub-Lead N's physical thread -> automatically retires Sub-Lead N, detaches adopted worker intact,
          // while cascading deletion ONLY to the disposable spawned subagent!
          const waitSubLeadRetired = yield* Effect.forkChild(
            hostBRt.supervision.changes.pipe(
              Stream.filter((snap) =>
                snap.bindings.some(
                  (b) => b.lead.leadId === HOST_B_SUBLEAD_REF.leadId && b.state === "retired",
                ),
              ),
              Stream.runHead,
            ),
          );
          yield* hostBRt.orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("cmd:delete-sublead-n"),
            threadId: HOST_B_SUBLEAD_THREAD_ID,
          });
          yield* Fiber.join(waitSubLeadRetired);

          const adoptedAfterDelete = yield* hostBRt.projections.getThread(SHARED_WORKER_THREAD_ID);
          expect(adoptedAfterDelete.deletedAt).toBeNull();
          expect(adoptedAfterDelete.archivedAt).toBeNull();
          expect(adoptedAfterDelete.lineage).toEqual(workerBefore.lineage);
          expect(adoptedAfterDelete.worktreePath).toBe(repos.projectC);
          expect(adoptedAfterDelete.group?.id).toBe("grp-release");
          expect((yield* hostBRt.supervision.getEdgeForSubject(workerSubject))?.parent).toBeNull();

          // Disposable spawned subagent WAS cascaded to deleted.
          const spawnedAfterDelete = yield* hostBRt.projections.getThread(spawnedChildId);
          expect(spawnedAfterDelete.deletedAt).not.toBeNull();
        }),
      ),
  );

  it.effect(
    "4. preserves #776 questionHeld: refuses direct auto/steer/restart without consuming receipt, queues explicit queue and supervisor wakes, runs answer first, then delivers wake once",
    () =>
      provideTwoHostServices(
        Effect.gen(function* () {
          const { hostB } = yield* bootTwoHostFixture();
          const hostBRt = yield* hostB.runtime();

          // Adopt SHARED_WORKER_THREAD_ID under Host B Lead L.
          yield* hostBRt.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:q776-adopt"),
            child: {
              kind: "worker",
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: SHARED_WORKER_THREAD_ID,
            },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: HOST_B_LEAD_REF,
          });

          // Complete an initial turn on Lead L and leave a pending message-backed question on it.
          yield* hostB.startActiveTurn({
            threadId: HOST_B_LEAD_G1_THREAD_ID,
            text: "Initial lead turn before question.",
            commandId: "cmd:q776-init",
            messageId: "msg:q776-init",
          });
          yield* hostB.seedPendingMessageQuestion({
            threadId: HOST_B_LEAD_G1_THREAD_ID,
            requestId: SHARED_REQUEST_ID,
            question: "Approve rollout target?",
          });

          // Give SHARED_WORKER_THREAD_ID an active turn so it can send to Lead L via MCP.
          yield* hostB.startActiveTurn({
            threadId: SHARED_WORKER_THREAD_ID,
            text: "Worker active turn.",
            commandId: "cmd:q776-worker-active",
            messageId: "msg:q776-worker-active",
            hold: true,
          });
          const workerScope = hostB.makeThreadScope(SHARED_WORKER_THREAD_ID);

          // Direct auto / steer / restart refuse without consuming their clientRequestId receipt.
          const sharedSendKey = "q776-reusable-key";
          for (const mode of ["auto", "steer", "restart"] as const) {
            const refused = yield* Effect.flip(
              hostBRt.mcpService.sendToThread(workerScope, {
                threadId: HOST_B_LEAD_G1_THREAD_ID,
                message: `Refused ${mode} while question pending.`,
                mode,
                clientRequestId: sharedSendKey,
              }),
            );
            expect(refused.code).toBe("thread_not_sendable");
          }

          // Reusing the exact same clientRequestId with explicit mode: "queue" succeeds (proving refusal consumed no receipt!).
          const queuedDirect = yield* hostBRt.mcpService.sendToThread(workerScope, {
            threadId: HOST_B_LEAD_G1_THREAD_ID,
            message: "Queued direct note behind question.",
            mode: "queue",
            clientRequestId: sharedSendKey,
          });
          expect(queuedDirect.delivery).toBe("queued");
          expect(queuedDirect.waitingOnQuestion).toBe(true);

          // Supervised child wake also queues durably behind the pending question with questionHeld: true.
          const wakeKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOST_B_ENV,
            sourceThreadId: SHARED_WORKER_THREAD_ID,
            eventKind: "completion",
            subjectId: "task:q776-child",
            terminalOccurrence: "settled",
          });
          const admitted = yield* hostBRt.delivery.enqueueWake({
            eventKey: wakeKey,
            recipient: HOST_B_LEAD_REF,
            source: { environmentId: HOST_B_ENV, threadId: SHARED_WORKER_THREAD_ID },
            kind: "completion",
            summary: TrimmedNonEmptyString.make("Worker completed behind question"),
            text: TrimmedNonEmptyString.make("SUPERVISED_WAKE_AFTER_QUESTION"),
          });
          expect(admitted.replayed).toBe(false);
          yield* hostBRt.delivery.drain();

          const leadBeforeAnswer = yield* hostBRt.projections.getThreadRecords(
            HOST_B_LEAD_G1_THREAD_ID,
            ["runs", "runtimeRequests"],
          );
          expect(
            leadBeforeAnswer.runtimeRequests.find((r) => r.id === SHARED_REQUEST_ID)?.status,
          ).toBe("pending");
          const heldQueuedRuns = leadBeforeAnswer.runs.filter((r) => r.status === "queued");
          expect(heldQueuedRuns).toHaveLength(2);
          for (const queued of heldQueuedRuns) {
            expect(queued.explicitQueue).toBe(true);
            expect(queued.queueHeld).toBe(true);
            expect(queued.questionHeld).toBe(true);
          }

          // Answer the pending question -> answer turn runs FIRST, then each released queued run drains deterministically!
          const awaitRunStatusFrom = (afterSequence: number, runId: RunId, status: string) =>
            hostBRt.orchestrator.streamDomainEventsFrom(afterSequence).pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === HOST_B_LEAD_G1_THREAD_ID &&
                  event.payload.id === runId &&
                  event.payload.status === status,
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          const completeHeldTurnAndDrainCapture = Effect.fn("completeHeldTurnAndDrainCapture")(
            function* (hold: HeldTurnHandle, runId: RunId, reply: string) {
              const seqBeforeRelease = yield* hostBRt.orchestrator.getLatestEventSequence();
              yield* hold.release(reply);
              yield* awaitRunStatusFrom(seqBeforeRelease, runId, "completed");
              // Drain checkpoint.capture so Orchestrator's run-update reactor promotes the next queued run.
              yield* hostBRt.worker.drain();
            },
          );
          const wakeQueuedRunId = heldQueuedRuns.find((r) => r.id !== queuedDirect.runId)!.id;

          // 1. Answer turn executes first. Register directHold BEFORE releasing/draining so
          //    checkpoint.capture -> queue promotion can never start queuedDirect unheld.
          const seqBeforeAnswer = yield* hostBRt.orchestrator.getLatestEventSequence();
          const answerHold = yield* hostBRt.adapter.holdThread(HOST_B_LEAD_G1_THREAD_ID);
          yield* hostBRt.orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("cmd:q776-answer"),
            threadId: HOST_B_LEAD_G1_THREAD_ID,
            requestId: SHARED_REQUEST_ID,
            answers: { choice: "Proceed" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* hostBRt.worker.drain();
          const answerTurn = yield* answerHold.awaitStarted;
          const directHold = yield* hostBRt.adapter.holdThread(HOST_B_LEAD_G1_THREAD_ID);
          yield* completeHeldTurnAndDrainCapture(answerHold, answerTurn.runId, "Answer handled.");
          yield* awaitRunStatusFrom(seqBeforeAnswer, queuedDirect.runId, "starting");

          // 2. Direct queued note runs next. Register wakeHold BEFORE releasing/draining.
          const seqBeforeDirect = yield* hostBRt.orchestrator.getLatestEventSequence();
          yield* hostBRt.worker.drain();
          yield* directHold.awaitStarted;
          const wakeHold = yield* hostBRt.adapter.holdThread(HOST_B_LEAD_G1_THREAD_ID);
          yield* completeHeldTurnAndDrainCapture(
            directHold,
            queuedDirect.runId,
            "Direct queued handled.",
          );
          yield* awaitRunStatusFrom(seqBeforeDirect, wakeQueuedRunId, "starting");

          // 3. Supervised wake runs last and delivers exactly once.
          yield* hostBRt.worker.drain();
          yield* wakeHold.awaitStarted;
          yield* completeHeldTurnAndDrainCapture(wakeHold, wakeQueuedRunId, "Wake handled.");
          yield* hostBRt.delivery.drain();

          const leadTurns = (yield* Ref.get(hostBRt.adapter.capturedTurns)).filter(
            (t) => t.threadId === HOST_B_LEAD_G1_THREAD_ID,
          );
          // Turn 0: initial turn; Turn 1: question answer; Turn 2: direct queued note; Turn 3: supervised wake.
          expect(leadTurns).toHaveLength(4);
          expect(leadTurns[1]?.text).toContain("Proceed");
          expect(leadTurns[2]?.text).toContain("Queued direct note behind question.");
          expect(leadTurns[3]?.text).toContain("SUPERVISED_WAKE_AFTER_QUESTION");

          // Independent outcome counts: 1 admission receipt, 1 dispatched wake, 1 wake turn, 1 acknowledgement.
          const wakeTurns = leadTurns.filter((t) =>
            t.text.includes("SUPERVISED_WAKE_AFTER_QUESTION"),
          );
          const metrics = yield* hostB.wakeMetrics(HOST_B_LEAD_G1_THREAD_ID);
          expect(metrics.admissionReceipts).toBe(1);
          expect(metrics.dispatchedWakes).toBe(1);
          expect(wakeTurns).toHaveLength(1);
          expect(metrics.acknowledgedWakes).toBe(1);
        }),
      ),
  );

  it.effect(
    "5. proves kill/restart recovery, atomic EventSink admission before detach, adoption watermark, and lead rotation (gen 1 -> gen 2) with exact wake counts",
    () =>
      provideTwoHostServices(
        Effect.gen(function* () {
          const { hostB } = yield* bootTwoHostFixture({ startHostBDelivery: false });
          const hostB1 = yield* hostB.runtime();

          // 5a. Adoption watermark: historical completed run before adoption MUST NOT replay on startup/restart!
          const historicalWorker = ThreadId.make("thread:historical-worker");
          yield* hostB.createThread({
            threadId: historicalWorker,
            projectId: PROJECT_C_ID,
            runtimeMode: "approval-required",
          });
          yield* hostB.startActiveTurn({
            threadId: historicalWorker,
            text: "Historical work completed before adoption.",
            commandId: "cmd:hist-run",
            messageId: "msg:hist-run",
          });
          yield* TestClock.adjust(Duration.seconds(10));
          yield* hostB1.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:adopt-historical"),
            child: {
              kind: "worker",
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: historicalWorker,
            },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: HOST_B_LEAD_REF,
          });

          // 5b. Atomic EventSink admission: adopt SHARED_WORKER_THREAD_ID under Lead L, record a delegated task on
          // a physical parent, complete it while SupervisorDelivery is NOT started, immediately detach, then CRASH/RESTART!
          const physicalParent = ThreadId.make("thread:phys-parent-atomic");
          yield* hostB.createThread({
            threadId: physicalParent,
            projectId: PROJECT_C_ID,
            runtimeMode: "approval-required",
          });
          yield* hostB1.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:atomic-adopt-worker"),
            child: {
              kind: "worker",
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: SHARED_WORKER_THREAD_ID,
            },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: HOST_B_LEAD_REF,
          });

          // Hold Lead L (g1) busy so wakes queue unconsumed on g1 until rotation!
          yield* hostB.startActiveTurn({
            threadId: HOST_B_LEAD_G1_THREAD_ID,
            text: "Lead g1 active turn holding queue.",
            commandId: "cmd:g1-busy",
            messageId: "msg:g1-busy",
            hold: true,
          });
          const physParentRunId = yield* hostB.startActiveTurn({
            threadId: physicalParent,
            text: "Physical parent tracking delegated worker.",
            commandId: "cmd:phys-parent-run",
            messageId: "msg:phys-parent-run",
            hold: true,
          });
          const physParentRun = (yield* hostB1.projections.getThreadRecords(physicalParent, [
            "runs",
          ])).runs.find((r) => r.id === physParentRunId)!;

          const reqRes = yield* hostB1.orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("cmd:atomic-task-req"),
            parentThreadId: physicalParent,
            parentRunId: physParentRun.id,
            parentNodeId: physParentRun.rootNodeId!,
            task: "Atomic EventSink completion task",
            driver: CODEX_DRIVER,
            modelSelection: DEFAULT_MODEL_SELECTION,
            remoteChild: {
              environmentId: HOST_B_ENV,
              threadId: SHARED_WORKER_THREAD_ID,
              label: "shuvbot",
            },
            completionWake: "always",
          });
          const taskId = (
            reqRes.storedEvents.find((s) => s.event.type === "subagent.updated")!.event.payload as {
              readonly id: NodeId;
            }
          ).id;

          // Complete the task -> EventSink synchronously inserts into shuv_supervisor_deliveries and disposes physical wake.
          yield* hostB1.orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("cmd:atomic-task-done"),
            parentThreadId: physicalParent,
            taskId,
            status: "completed",
            result: "ATOMIC_RESULT_SURVIVES_DETACH_AND_RESTART",
          });
          const physSub = (yield* hostB1.projections.getThreadRecords(physicalParent, [
            "subagents",
          ])).subagents.find((s) => s.id === taskId);
          expect(physSub?.completionDelivery?.state).toBe("disposed");

          // Immediately detach worker BEFORE delivery starts!
          yield* hostB1.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:atomic-immediate-detach"),
            child: {
              kind: "worker",
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: SHARED_WORKER_THREAD_ID,
            },
            expectedParent: HOST_B_LEAD_REF,
            expectedRevision: NonNegativeInt.make(1),
            parent: null,
          });

          // Drain once onto busy Lead L (g1) so the wake becomes `dispatched` (queued on g1), then CRASH/RESTART Host B!
          yield* hostB1.delivery.drain();
          const atomicKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOST_B_ENV,
            sourceThreadId: SHARED_WORKER_THREAD_ID,
            eventKind: "completion",
            subjectId: taskId,
            terminalOccurrence: "settled",
          });
          const dispatchedOnG1 = yield* hostB1.delivery.getDelivery(atomicKey);
          expect(dispatchedOnG1?.state).toBe("dispatched");
          expect(dispatchedOnG1?.claimedGeneration).toBe(1);
          expect(dispatchedOnG1?.claimedTargetThreadId).toBe(HOST_B_LEAD_G1_THREAD_ID);

          // Real crash/restart of Host B against on-disk statev2.sqlite!
          const hostB2 = yield* hostB.restart({ startDelivery: true, startSupervision: true });

          // Verify historical pre-adoption worker still has ZERO wake rows after restart catch-up!
          const allAfterRestart = yield* hostB2.delivery.listDeliveries();
          expect(allAfterRestart.some((d) => d.source.threadId === historicalWorker)).toBe(false);
          expect(allAfterRestart).toHaveLength(1);

          // 5c. Rotate Lead L from (g1, gen=1) -> (g2, gen=2) while wake is queued unconsumed on g1.
          // Stale expectedGeneration: 0 fails closed first.
          expect(
            (yield* Effect.flip(
              hostB2.supervision.dispatch({
                type: "lead.bind",
                commandId: CommandId.make("cmd:rotate-stale-gen"),
                lead: HOST_B_LEAD_REF,
                role: "lead",
                expectedGeneration: NonNegativeInt.make(0),
                expectedThread: {
                  environmentId: HOST_B_ENV,
                  threadId: HOST_B_LEAD_G1_THREAD_ID,
                },
                target: {
                  environmentId: HOST_B_ENV,
                  projectId: PROJECT_C_ID,
                  threadId: HOST_B_LEAD_G2_THREAD_ID,
                },
              }),
            )).reason,
          ).toBe("stale_binding");

          const rotated = yield* hostB2.supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:rotate-g1-to-g2"),
            lead: HOST_B_LEAD_REF,
            role: "lead",
            expectedGeneration: NonNegativeInt.make(1),
            expectedThread: {
              environmentId: HOST_B_ENV,
              threadId: HOST_B_LEAD_G1_THREAD_ID,
            },
            target: {
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: HOST_B_LEAD_G2_THREAD_ID,
            },
          });
          expect(rotated.binding?.generation).toBe(2);

          // Drain delivery and effect worker on restarted Host B -> queued wake cancels on g1 and executes ONCE on g2!
          yield* hostB2.delivery.drain();
          yield* hostB2.worker.drain();

          const g1QueuedAfter = (yield* hostB2.projections.getThreadRecords(
            HOST_B_LEAD_G1_THREAD_ID,
            ["runs"],
          )).runs.filter((r) => r.userMessageId === dispatchedOnG1?.deliveryReceiptId);
          expect(g1QueuedAfter).toHaveLength(1);
          expect(g1QueuedAfter[0]?.status).toBe("cancelled");

          const finalRecord = yield* hostB2.delivery.getDelivery(atomicKey);
          expect(finalRecord?.claimedGeneration).toBe(2);
          expect(finalRecord?.claimedTargetThreadId).toBe(HOST_B_LEAD_G2_THREAD_ID);
          expect(finalRecord?.state).toBe("acknowledged");

          const g2Runs = (yield* hostB2.projections.getThreadRecords(HOST_B_LEAD_G2_THREAD_ID, [
            "runs",
          ])).runs;
          expect(g2Runs).toHaveLength(1);

          // Separate independent counts: 1 admission receipt, 2 dispatch attempts (gen 1 + gen 2 redrive),
          // 1 provider turn executed on g2, and 1 acknowledgement.
          const metrics = yield* hostB.wakeMetrics(HOST_B_LEAD_G2_THREAD_ID);
          expect(metrics.admissionReceipts).toBe(1);
          expect(metrics.dispatchedWakes).toBe(2);
          expect(metrics.providerTurns).toBe(1);
          expect(metrics.acknowledgedWakes).toBe(1);
          const g2Turns = (yield* Ref.get(hostB2.adapter.capturedTurns)).filter(
            (t) => t.threadId === HOST_B_LEAD_G2_THREAD_ID,
          );
          expect(g2Turns[0]?.text).toContain("ATOMIC_RESULT_SURVIVES_DETACH_AND_RESTART");
        }),
      ),
  );

  it.effect(
    "6. enforces unique project/assignment search identity (0010_ProjectAssignmentSearch) and merge safety with zero merges, zero pushes, and zero permission widening",
    () =>
      provideTwoHostServices(
        Effect.gen(function* () {
          const { hostA, hostB, repos } = yield* bootTwoHostFixture();
          const hostBRt = yield* hostB.runtime();
          const now = yield* DateTime.now;

          // Adopt SHARED_WORKER_THREAD_ID under Lead L so PR terminal events route to Lead L.
          yield* hostBRt.supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:s6-adopt"),
            child: {
              kind: "worker",
              environmentId: HOST_B_ENV,
              projectId: PROJECT_C_ID,
              threadId: SHARED_WORKER_THREAD_ID,
            },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: HOST_B_LEAD_REF,
          });

          // 6a. Unique destination project/assignment search identity via 0010_ProjectAssignmentSearch.
          const assignmentThreadId = ThreadId.make(
            `${PROJECT_ASSIGNMENT_THREAD_PREFIX}${PROJECT_C_ID}:canonical-worker`,
          );
          yield* hostB.createThread({
            threadId: assignmentThreadId,
            projectId: PROJECT_C_ID,
            title: "Canonical Assignment Worker",
            runtimeMode: "approval-required",
          });
          yield* hostB.startActiveTurn({
            threadId: assignmentThreadId,
            text: "UniqueSearchTokenZeta987 implemented in Project C.",
            commandId: "cmd:s6-assign-msg",
            messageId: "msg:s6-assign-msg",
          });

          const searchResult = yield* hostBRt.search.searchThreads({
            query: "UniqueSearchTokenZeta987",
          });
          const matchingThreads = searchResult.matches.filter(
            (item) => item.threadId === assignmentThreadId,
          );
          expect(searchResult.matches).toHaveLength(1);
          expect(matchingThreads).toHaveLength(1);
          expect(matchingThreads[0]?.projectId).toBe(PROJECT_C_ID);

          // 6b. Simulated PR terminal events (open -> merged + backfill duplicate, plus a distinct closed PR)
          // deliver deduplicated wakes to Lead L without triggering any merge or push.
          const seqBeforePrMerged = yield* hostBRt.orchestrator.getLatestEventSequence();
          yield* hostBRt.delivery.handleEvent({
            id: EventId.make("ev:s6-pr-open"),
            type: "thread.pull-request-link-updated",
            threadId: SHARED_WORKER_THREAD_ID,
            occurredAt: now,
            payload: makePullRequestLink({ number: 781, state: "open" }),
          });
          yield* hostBRt.delivery.handleEvent({
            id: EventId.make("ev:s6-pr-merged-1"),
            type: "thread.pull-request-link-updated",
            threadId: SHARED_WORKER_THREAD_ID,
            occurredAt: now,
            payload: makePullRequestLink({ number: 781, state: "merged", mergedAt: null }),
          });
          yield* hostBRt.delivery.handleEvent({
            id: EventId.make("ev:s6-pr-merged-2"),
            type: "thread.pull-request-link-updated",
            threadId: SHARED_WORKER_THREAD_ID,
            occurredAt: now,
            payload: makePullRequestLink({
              number: 781,
              state: "merged",
              updatedAt: "2026-12-30T00:06:00.000Z",
              mergedAt: "2026-12-30T00:05:30.000Z",
            }),
          });
          yield* hostBRt.delivery.drain();
          yield* hostBRt.worker.drain();
          yield* hostBRt.orchestrator.streamDomainEventsFrom(seqBeforePrMerged).pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === HOST_B_LEAD_G1_THREAD_ID &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* hostBRt.worker.drain();

          const seqBeforePrClosed = yield* hostBRt.orchestrator.getLatestEventSequence();
          yield* hostBRt.delivery.handleEvent({
            id: EventId.make("ev:s6-pr-closed"),
            type: "thread.pull-request-link-updated",
            threadId: SHARED_WORKER_THREAD_ID,
            occurredAt: now,
            payload: makePullRequestLink({ number: 782, state: "closed" }),
          });
          yield* hostBRt.delivery.drain();
          yield* hostBRt.worker.drain();
          yield* hostBRt.orchestrator.streamDomainEventsFrom(seqBeforePrClosed).pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === HOST_B_LEAD_G1_THREAD_ID &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* hostBRt.worker.drain();
          yield* hostBRt.delivery.drain();

          const prMergedKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOST_B_ENV,
            sourceThreadId: SHARED_WORKER_THREAD_ID,
            eventKind: "pr-terminal",
            subjectId: "github.com/shuv1337/s2code#781",
            terminalOccurrence: "merged",
          });
          const prClosedKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOST_B_ENV,
            sourceThreadId: SHARED_WORKER_THREAD_ID,
            eventKind: "pr-terminal",
            subjectId: "github.com/shuv1337/s2code#782",
            terminalOccurrence: "closed",
          });
          expect((yield* hostBRt.delivery.getDelivery(prMergedKey))?.state).toBe("acknowledged");
          expect((yield* hostBRt.delivery.getDelivery(prClosedKey))?.state).toBe("acknowledged");
          expect(
            (yield* hostBRt.delivery.listDeliveries()).filter((d) => d.eventKind === "pr-terminal"),
          ).toHaveLength(2);

          // 6c. Active project assignment merge hold blocks pull_request_merge and escape channels
          // (create_threads, t3_thread_send to unrelated thread, cross-host delegate_task) without widening permissions.
          yield* hostB.startActiveTurn({
            threadId: assignmentThreadId,
            text: "Attempt merge under active project assignment hold.",
            commandId: "cmd:s6-assign-hold-turn",
            messageId: "msg:s6-assign-hold-turn",
            hold: true,
          });
          const assignmentScope = hostB.makeThreadScope(assignmentThreadId);

          const mergeAttempt = yield* hostB.callTool(
            "pull_request_merge",
            { expectedHeadSha: "deadbeef" },
            assignmentScope,
          );
          expect(mergeAttempt.isError).toBe(true);
          expect(toolResultText(mergeAttempt)).toContain("on hold for this project assignment");

          const createEscape = yield* hostB.callTool(
            "create_threads",
            { threads: [{ title: "Escape", prompt: "Bypass merge hold." }] },
            assignmentScope,
          );
          expect(createEscape.isError).toBe(true);
          expect(toolResultText(createEscape)).toContain("merge hold");

          const sendEscape = yield* hostB.callTool(
            "t3_thread_send",
            { threadId: HOST_B_UNFENCED_USER_THREAD_ID, message: "Merge PR #781." },
            assignmentScope,
          );
          expect(sendEscape.isError).toBe(true);
          expect(toolResultText(sendEscape)).toContain("merge hold");

          const remoteEscape = yield* hostB.callTool(
            "delegate_task",
            {
              task: "Attempt cross-host merge bypass.",
              target: {
                environmentId: HOST_A_ENV,
                projectId: PROJECT_A_ID,
                providerInstanceId: CODEX_INSTANCE_ID,
                model: DEFAULT_MODEL_SELECTION.model,
              },
            },
            assignmentScope,
          );
          expect(remoteEscape.isError).toBe(true);
          expect(toolResultText(remoteEscape)).toContain("merge hold");

          // Final zero-side-effect invariant across BOTH hosts: 0 merge calls, 0 pushes, 0 permission widening.
          expect((yield* hostA.wakeMetrics()).mergeCalls).toBe(0);
          expect((yield* hostA.wakeMetrics()).pushCalls).toBe(0);
          expect((yield* hostB.wakeMetrics()).mergeCalls).toBe(0);
          expect((yield* hostB.wakeMetrics()).pushCalls).toBe(0);
          expect((yield* hostBRt.threads.getThreadShell(assignmentThreadId))?.runtimeMode).toBe(
            "approval-required",
          );

          // Non-vacuous check: Host B's SourceControlRepositoryService push path must hit the push spy.
          yield* Effect.exit(
            hostBRt.repositories.publishRepository({
              cwd: repos.projectC,
              provider: SourceControlProviderKind.make("github"),
              repository: "local/probe",
              visibility: "private",
              protocol: "https",
            }),
          );
          expect((yield* hostB.wakeMetrics()).pushCalls).toBe(1);
        }),
      ),
  );
});
