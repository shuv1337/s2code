import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import { isProjectDispatchParent } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TrimmedNonEmptyString, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  canonicalWakePayloadFingerprint,
  isCanonicalSupervisorWakeEventKey,
  type LeadSupervisionError,
} from "@t3tools/contracts/leadSupervision";
import type { OrchestratorWeightsError } from "@t3tools/contracts/orchestratorWeights";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LeadSupervision from "../../../orchestration-v2/LeadSupervision.ts";
import * as OrchestratorWeights from "../../../orchestration-v2/OrchestratorWeights.ts";
import * as SupervisorDelivery from "../../../orchestration-v2/SupervisorDelivery.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import {
  assertSendableThread,
  assertTargetWithinLimits,
  PROJECT_HOLD_OWNER_WORK_MESSAGE,
  readCaller,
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
      error.reason === "capability_denied"
        ? "capability_denied"
        : error.reason === "request_conflict"
          ? "invalid_request"
          : error.reason === "target_unavailable"
            ? "thread_not_sendable"
            : "orchestration_error",
    message: `${error.reason}: ${error.message}`,
  });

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
  t3_lead_wake_deliver: McpToolAccess.writesThreads(
    (input) => [input.target.threadId],
    (input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const { scope, threads, limits } = caller;
        if (scope.thread !== undefined || scope.client?.linked !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "t3_lead_wake_deliver is restricted to authenticated linked peer callers.",
          });
        }
        const grantedScopes = mcpClientScopes(scope.client.access);
        if (!grantedScopes.includes(AuthOrchestrationOperateScope)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `This linked peer lacks the required ${AuthOrchestrationOperateScope} scope for wake delivery.`,
          });
        }
        if (input.target.environmentId !== scope.environmentId) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Target environment does not match this host.",
          });
        }
        if (
          input.eventKey !== input.wake.eventKey ||
          !isCanonicalSupervisorWakeEventKey(input.wake)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Wake eventKey does not canonically match wake metadata.",
          });
        }
        if (canonicalWakePayloadFingerprint(input.wake) !== input.payloadFingerprint) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Wake payloadFingerprint does not match canonical payload bytes.",
          });
        }
        if (input.wake.source.environmentId === scope.environmentId) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "A linked peer cannot deliver wakes claiming local source provenance.",
          });
        }
        // Optional T3-Sender-Thread header is never treated as proof of peer identity (peer
        // ownership is bound to scope.client.sessionId), but when present it must not contradict
        // wake source/home or claim local provenance.
        const senderThread = scope.client.senderThread;
        if (senderThread !== undefined) {
          if (senderThread.environmentId === scope.environmentId) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Linked peer sender provenance cannot claim this local environment.",
            });
          }
          const matchesSourcePeer =
            senderThread.environmentId === input.wake.source.environmentId &&
            senderThread.threadId === input.wake.source.threadId;
          const matchesHomePeer =
            senderThread.environmentId === input.wake.recipient.homeEnvironmentId;
          if (!matchesSourcePeer && !matchesHomePeer) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                "Linked peer sender provenance does not match the wake source or recipient home environment.",
            });
          }
        }

        const authorizeLocalTarget = Effect.fn("t3_lead_wake_deliver.authorizeLocalTarget")(
          function* (threadId: ThreadId) {
            const shell = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError(unavailable));
            if (shell === null || shell.deletedAt !== null) {
              return yield* new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: `Target thread "${threadId}" was not found.`,
              });
            }
            yield* assertSendableThread(shell, undefined);
            yield* assertSameLink(caller, shell);
            yield* assertTargetWithinLimits(limits, shell, scope.client);
            return shell;
          },
        );

        const targetShell = yield* authorizeLocalTarget(input.target.threadId);
        if (targetShell.archivedAt !== null || targetShell.handoff?.state === "departed") {
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_sendable",
            message: `Target thread "${input.target.threadId}" is archived or departed.`,
          });
        }
        if (targetShell.projectId !== input.target.projectId) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Target projectId does not match the local destination thread.",
          });
        }

        const deliveryOption = yield* Effect.serviceOption(SupervisorDelivery.SupervisorDelivery);
        if (Option.isNone(deliveryOption)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Supervisor delivery service is unavailable on this environment.",
          });
        }
        return yield* deliveryOption.value
          .acceptInboundWake(input, {
            peerSessionId: scope.client.sessionId,
            ...(senderThread === undefined ? {} : { linkedSender: senderThread }),
            authorizeExistingTarget: (existingThreadId) =>
              authorizeLocalTarget(existingThreadId).pipe(
                Effect.asVoid,
                Effect.mapError(
                  (error) =>
                    new SupervisorDelivery.SupervisorDeliveryError({
                      reason:
                        error.code === "capability_denied" ||
                        error.code === "runtime_mode_escalation_denied" ||
                        error.code === "interaction_mode_escalation_denied"
                          ? "capability_denied"
                          : "target_unavailable",
                      detail: TrimmedNonEmptyString.make(error.message),
                    }),
                ),
              ),
          })
          .pipe(Effect.mapError(mapSupervisorDeliveryError));
      }),
    { restrictProjectHoldToDescendants: true },
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
