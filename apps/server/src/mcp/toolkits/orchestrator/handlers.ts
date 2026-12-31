import { type ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import { isProjectAssignment, projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import {
  isProjectDispatchParent,
  linkOriginIsFenced,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { LeadSupervisionError } from "@t3tools/contracts/leadSupervision";
import type { OrchestratorWeightsError } from "@t3tools/contracts/orchestratorWeights";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { DispatchModeLimit } from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as LeadSupervision from "../../../orchestration-v2/LeadSupervision.ts";
import * as OrchestratorWeights from "../../../orchestration-v2/OrchestratorWeights.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as SupervisorDelivery from "../../../orchestration-v2/SupervisorDelivery.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import {
  assertProjectThreadSendAllowed,
  assertTargetWithinLimits,
  PROJECT_HOLD_OWNER_WORK_MESSAGE,
  readCaller,
  resolveProjectAssignmentLimits,
  unavailable,
} from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const withoutGroup = <T extends { readonly group?: unknown }>({ group: _, ...thread }: T) => thread;

const UNMATCHED_WAIT_CODES = {
  never_listed: "task_not_found_never_listed",
  foreground_subagent: "task_owned_by_foreground_subagent",
} as const;

const mapWeightsError = (error: OrchestratorWeightsError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "disabled" ? "capability_denied" : "orchestration_error",
    message: error.message,
  });

const mapLeadSupervisionError = (error: LeadSupervisionError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "capability_denied"
        ? "capability_denied"
        : error.reason === "persistence_error"
          ? "orchestration_error"
          : "invalid_request",
    message: `${error.reason}: ${error.message}`,
  });

const mapSupervisorDeliveryError = (error: SupervisorDelivery.SupervisorDeliveryError) =>
  new OrchestratorMcpFailure({
    code:
      error.modeRefusal === "runtime"
        ? "runtime_mode_escalation_denied"
        : error.modeRefusal === "interaction"
          ? "interaction_mode_escalation_denied"
          : error.reason === "capability_denied"
            ? "capability_denied"
            : error.reason === "target_unavailable"
              ? "thread_not_sendable"
              : error.reason === "persistence_error"
                ? "orchestration_error"
                : "invalid_request",
    message: `${error.reason}: ${error.message}`,
  });

const requireLinkedPeerCaller = Effect.fn("requireLinkedPeerCaller")(function* (
  toolName: string,
  requiredScope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const caller = yield* readCaller();
  if (caller.scope.thread !== undefined || caller.scope.client?.linked !== true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `${toolName} is restricted to authenticated linked peer callers.`,
    });
  }
  const grantedScopes = mcpClientScopes(caller.scope.client.access);
  if (!grantedScopes.includes(requiredScope)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `This linked peer lacks the required ${requiredScope} scope for ${toolName}.`,
    });
  }
  return {
    caller,
    linkAccess: caller.scope.client.access,
    peerSessionId: caller.scope.client.sessionId,
  };
});

const makeLinkedPeerTargetAuthorizer =
  (caller: Effect.Success<ReturnType<typeof readCaller>>) =>
  (threadId: ThreadId): Effect.Effect<void, SupervisorDelivery.SupervisorDeliveryError> =>
    Effect.gen(function* () {
      const target = yield* caller.threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(unavailable));
      if (target === null || target.deletedAt !== null)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Cannot verify link ownership of the wake target.",
        });
      const targetLimits = isProjectAssignment(target.id)
        ? yield* resolveProjectAssignmentLimits(caller.scope, caller.limits, target.projectId)
        : caller.limits;
      yield* assertTargetWithinLimits(targetLimits, target, caller.scope.client);
      yield* assertSameLink(caller, target);
      yield* assertProjectThreadSendAllowed(caller, target);
    }).pipe(
      Effect.mapError(
        (failure) =>
          new SupervisorDelivery.SupervisorDeliveryError({
            reason:
              failure.code === "orchestration_error" ? "persistence_error" : "capability_denied",
            detail: TrimmedNonEmptyString.make(failure.message),
          }),
      ),
    );

const makeLinkedPeerCancelAuthorizer =
  (caller: Effect.Success<ReturnType<typeof readCaller>>) =>
  (threadId: ThreadId): Effect.Effect<void, SupervisorDelivery.SupervisorDeliveryError> =>
    Effect.gen(function* () {
      const target = yield* caller.threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(unavailable));
      if (target === null || target.deletedAt !== null) return;
      // Cancelling an already-admitted wake must succeed even if the target thread's mode
      // was raised above the peer's limit after admission; still enforce link ownership.
      yield* assertSameLink(caller, target);
    }).pipe(
      Effect.mapError(
        (failure) =>
          new SupervisorDelivery.SupervisorDeliveryError({
            reason:
              failure.code === "orchestration_error" ? "persistence_error" : "capability_denied",
            detail: TrimmedNonEmptyString.make(failure.message),
          }),
      ),
    );

const requireOrchestratorWeightsWriter = Effect.gen(function* () {
  const { scope, caller } = yield* readCaller();
  if (
    scope.client !== undefined ||
    scope.thread === undefined ||
    scope.thread.subagent ||
    scope.thread.threadId !== projectOrchestratorThreadId(scope.environmentId) ||
    caller === undefined ||
    !isProjectDispatchParent(caller)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Manage Orchestrator model weights from this environment's Orchestrator conversation.",
    });
  }
});

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  orchestrator_usage_limits: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const target = PeerForwarding.remoteTarget(scope, input.environmentId);
      if (target !== undefined) {
        const forwarding = yield* PeerForwarding.PeerForwarding;
        return yield* forwarding.call(
          scope,
          OrchestratorToolkit.tools.orchestrator_usage_limits,
          target,
          input,
        );
      }
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.usageLimits(scope);
    }),
  ),
  orchestrator_weights: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      yield* readCaller();
      const weights = yield* OrchestratorWeights.OrchestratorWeights;
      return yield* weights.snapshot().pipe(Effect.mapError(mapWeightsError));
    }),
  ),
  orchestrator_record_trials: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireOrchestratorWeightsWriter;
      const weights = yield* OrchestratorWeights.OrchestratorWeights;
      return yield* weights.recordTrials(input).pipe(Effect.mapError(mapWeightsError));
    }),
  ),
  orchestrator_clear_trials: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireOrchestratorWeightsWriter;
      const weights = yield* OrchestratorWeights.OrchestratorWeights;
      return yield* weights.clearTrials(input).pipe(Effect.mapError(mapWeightsError));
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.delegateTask(scope, input);
    }),
  ),
  dispatch_projects: McpToolAccess.actsAsCaller((input, activeRunId) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.dispatchProjects(scope, input, activeRunId ?? undefined);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.mapError((cause) => {
            const failure = new OrchestratorMcpFailure({
              code:
                cause.reason === "unmatched" && cause.unmatchedKind !== "foreground_subagent"
                  ? "task_not_found"
                  : cause.reason === "unmatched" ||
                      cause.reason === "unsupported" ||
                      cause.reason === "user_action_unsupported"
                    ? "invalid_request"
                    : "orchestration_error",
              message: cause.message,
            });
            // The tool error also carries why nothing matched.
            return cause.unmatchedKind === undefined
              ? failure
              : Object.defineProperty(failure, ToolFailures.FailureCode, {
                  value: UNMATCHED_WAIT_CODES[cause.unmatchedKind],
                });
          }),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(
      ({
        scheduledTaskId,
        prompt,
        title,
        schedule,
        enabled,
        freshSession,
        bindToCurrentThread,
        sendMode,
      }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            prompt,
            title,
            schedule,
            enabled,
            freshSession,
            bindToCurrentThread,
            sendMode,
          });
        }),
      { projectHoldRefused: PROJECT_HOLD_OWNER_WORK_MESSAGE },
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.listThreads(scope, input);
      }),
    ),
    (_input, _environmentId, listed) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) => ({
        ...listed,
        threads: listed.threads.map((thread) => {
          const row = OrchestratorMcpService.threadListRowFor(scope, listed.projectId, thread);
          return scope.threadGroups === true ? row : withoutGroup(row);
        }),
      })),
  ),
  t3_thread_read: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.readThread(scope, input);
      }),
    ),
    (input, _environmentId, read) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) => {
        const page = OrchestratorMcpService.threadReadPageFor(scope, input, read);
        return scope.threadGroups === true ? page : { ...page, thread: withoutGroup(page.thread) };
      }),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
      { restrictProjectHoldToDescendants: true },
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        return yield* remote.followUp(scope, environmentId, input, sent);
      }),
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_thread_handoff: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const handoff = yield* ThreadHandoff.ThreadHandoff;
        // An agent only asks: the user confirms in the thread and picks the machine.
        const proposed = yield* handoff
          .propose(scope, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error.reason === "not_found"
                      ? "thread_not_found"
                      : error.reason === "refused"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        return {
          state: "proposed" as const,
          environmentId: proposed.environmentId ?? null,
          label: proposed.label ?? null,
          message: `The user was asked to confirm the move${
            proposed.label === undefined ? "" : ` to ${proposed.label}`
          } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
        };
      }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
  t3_thread_force_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.forceStopThread(scope, input);
      }),
  ),
  t3_lead_supervision: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { scope } = yield* readCaller();
      if (scope.thread !== undefined || scope.client === undefined || scope.client.linked) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "t3_lead_supervision is restricted to direct authorized external controller clients.",
        });
      }
      const grantedScopes = mcpClientScopes(scope.client.access);
      const requiredScope =
        input.command === undefined ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope;
      if (!grantedScopes.includes(requiredScope)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `This MCP client lacks the required ${requiredScope} scope for lead supervision.`,
        });
      }
      const supervisionOption = yield* Effect.serviceOption(LeadSupervision.LeadSupervision);
      if (Option.isNone(supervisionOption)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Lead supervision service is unavailable on this environment.",
        });
      }
      if (input.command === undefined) {
        const snapshot = yield* supervisionOption.value
          .snapshot()
          .pipe(Effect.mapError(mapLeadSupervisionError));
        return { snapshot };
      }
      const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
      const result = yield* supervisionOption.value
        .dispatch(input.command, {
          callerMaxRuntimeMode: ceiling.runtimeMode,
          callerMaxInteractionMode: ceiling.interactionMode,
          callerNamespace: scope.requestNamespace,
        })
        .pipe(Effect.mapError(mapLeadSupervisionError));
      return { result };
    }),
  ),
  t3_lead_target_inspect: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { caller, linkAccess } = yield* requireLinkedPeerCaller(
        "t3_lead_target_inspect",
        AuthOrchestrationReadScope,
      );
      const projectionStoreOption = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
      const thread = Option.isSome(projectionStoreOption)
        ? yield* projectionStoreOption.value
            .findThread(input.threadId)
            .pipe(Effect.mapError(unavailable))
        : yield* caller.threads.getThreadShell(input.threadId).pipe(Effect.mapError(unavailable));
      if (thread === null) {
        return {
          linkAccess,
          exists: false,
          active: false,
          projectId: null,
          runtimeMode: null,
          interactionMode: null,
        };
      }
      yield* assertSameLink(caller, thread);
      const active =
        thread.deletedAt === null &&
        thread.archivedAt === null &&
        thread.handoff?.state !== "departed" &&
        !isProviderNativeSubagentThread(thread);
      const effectiveLimits = isProjectAssignment(thread.id)
        ? yield* resolveProjectAssignmentLimits(caller.scope, caller.limits, thread.projectId)
        : caller.limits;
      if (active && thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "A fenced thread cannot answer requests in the source environment.",
        });
      return {
        linkAccess:
          linkAccess === "read-only" ||
          (effectiveLimits.interactionMode === "plan" && thread.interactionMode !== "plan")
            ? "read-only"
            : effectiveLimits.runtimeMode,
        exists: true,
        active,
        projectId: thread.projectId,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
      };
    }),
  ),
  t3_lead_wake_deliver: McpToolAccess.writesThreads(
    (input) => [input.target.threadId],
    (input) =>
      Effect.gen(function* () {
        const { caller, peerSessionId } = yield* requireLinkedPeerCaller(
          "t3_lead_wake_deliver",
          AuthOrchestrationOperateScope,
        );
        const deliveryOption = yield* Effect.serviceOption(SupervisorDelivery.SupervisorDelivery);
        if (Option.isNone(deliveryOption)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Supervisor delivery service is unavailable on this environment.",
          });
        }
        const limit = yield* DispatchModeLimit;
        if (!limit)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "A linked wake requires an authenticated dispatch limit.",
          });
        return yield* deliveryOption.value
          .receiveInboundWake({
            peerSessionId,
            ...input,
            maxRuntimeMode: limit.runtimeMode,
            maxInteractionMode: limit.interactionMode,
            authorizeTarget: makeLinkedPeerTargetAuthorizer(caller),
            authorizeCancelTarget: makeLinkedPeerCancelAuthorizer(caller),
          })
          .pipe(Effect.mapError(mapSupervisorDeliveryError));
      }),
    { restrictProjectHoldToDescendants: true },
  ),
  t3_lead_wake_cancel: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const { caller, peerSessionId } = yield* requireLinkedPeerCaller(
          "t3_lead_wake_cancel",
          AuthOrchestrationOperateScope,
        );
        const authorizeCancelTarget = makeLinkedPeerCancelAuthorizer(caller);
        yield* authorizeCancelTarget(input.target.threadId).pipe(
          Effect.mapError(mapSupervisorDeliveryError),
        );
        const deliveryOption = yield* Effect.serviceOption(SupervisorDelivery.SupervisorDelivery);
        if (Option.isNone(deliveryOption)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Supervisor delivery service is unavailable on this environment.",
          });
        }
        return yield* deliveryOption.value
          .cancelInboundWake({
            peerSessionId,
            eventKey: input.eventKey,
            expectedGeneration: input.expectedGeneration,
            target: input.target,
            reason: input.reason,
            authorizeTarget: authorizeCancelTarget,
          })
          .pipe(Effect.mapError(mapSupervisorDeliveryError));
      }),
    { linkedCallers: "allowed" },
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
