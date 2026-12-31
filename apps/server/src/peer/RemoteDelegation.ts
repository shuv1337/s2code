import {
  CommandId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  latestProviderTurnForAttempt,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  type ProviderInstanceId,
  ProviderDriverKind,
  isProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { type ProjectListRow, ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as LeadSupervision from "../orchestration-v2/LeadSupervision.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import {
  REMOTE_QUESTION_MESSAGE_PREFIX,
  remoteQuestionNotice,
  remoteQuestionPrefix,
} from "./remoteQuestion.ts";
import * as PeerLinks from "./PeerLinks.ts";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { SECRET_REQUEST_OPEN_IN_TASK_NOTE } from "@t3tools/contracts/secretRequest";
import {
  delegatedRunMayStillBeRunning,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { latestRootProviderFailureItem } from "@t3tools/shared/orchestrationV2ThreadError";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";

import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";

/** How long a follower waits on an ordinary child thread before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/**
 * Tracks ordinary child threads outside the parent's run tree, across local
 * projects or linked environments. The same durable task and follower wake
 * the parent; this environment's children use local thread services.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /** Records and follows an ordinary child thread, local or remote. */
    readonly record: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly parentRunId: RunId;
        readonly parentNodeId: NodeId;
        readonly modelSelection: ModelSelection;
        readonly remoteChild: OrchestrationV2RemoteTaskChild;
        readonly clientRequestId: string;
      },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `t3_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId">,
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the local or remote child thread, then completes its task as cancelled.
     * A task that already has its result keeps it; stopping its child still
     * cancels follow-up work.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The task's run state there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly readRun: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<Pick<OrchestratorMcpThreadRun, "status" | "retryState"> | null>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const leadSupervision = yield* Effect.serviceOption(LeadSupervision.LeadSupervision);
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  const localFailure = (error: { readonly _tag: string; readonly message: string }) =>
    new OrchestratorMcpFailure({
      code:
        error._tag === "ThreadManagementThreadNotFoundError"
          ? "thread_not_found"
          : error._tag === "ThreadManagementRunNotFoundError"
            ? "run_not_found"
            : "orchestration_error",
      message: error.message,
    });

  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const resultLocks = yield* KeyedLock.make<string>();

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const identity =
      here === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    if (identity === null) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const rows: Array<ProjectListRow> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      rows.push(...listed.projects);
      cursor = listed.nextCursor;
    }
    const matches = projectsWithRepository(rows, identity);
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${repositoryGroupingKeyOf(identity)}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /** The instance there of the driver the caller named, preferring the one this thread runs on, as a task here does. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
  ) {
    const { providers } = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {});
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    if (!providers.some((provider) => provider.driverKind === requested.driverKind)) {
      const matchingInstance = providers.find(
        (provider) => String(provider.providerInstanceId) === String(requested.driverKind),
      );
      if (matchingInstance !== undefined) {
        return yield* new OrchestratorMcpFailure({
          code: matchingInstance.canRunChildTask ? "invalid_request" : "provider_unavailable",
          message: `"${requested.driverKind}" is ${
            matchingInstance.canRunChildTask
              ? "an available provider instance"
              : "a registered provider instance"
          } (driver ${matchingInstance.driverKind}), not a driver kind. Pass target.providerInstanceId: "${requested.driverKind}" instead of target.driverKind.`,
        });
      }
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ?? candidates[0];
    if (chosen === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
      });
    }
    return chosen.providerInstanceId;
  });

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const parent = yield* threads
        .getThreadRecords(scope.thread.threadId, ["runs"], {
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
        })
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; any failed read is reported as thread not found
              new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: "The calling thread was not found.",
              }),
          ),
        );
      const parentRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Delegated tasks require an active run owned by this MCP provider session.",
        });
      }
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      if (target.pool !== undefined && !isProviderDriverKind(target.pool)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Aliases work on this environment only. For a linked environment, pass a provider and model.",
        });
      }
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      if (
        target.pool !== undefined &&
        (target.providerInstanceId !== undefined ||
          target.driverKind !== undefined ||
          target.options !== undefined)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "In a linked environment, target.pool takes only target.model; omit providerInstanceId, driverKind and options.",
        });
      }
      const inherited = parent.thread.modelSelection;
      const instanceId =
        target.driverKind === undefined
          ? (target.providerInstanceId ?? inherited.instanceId)
          : yield* resolveRemoteInstance(scope, target.environmentId, {
              driverKind: target.driverKind,
              providerInstanceId: target.providerInstanceId,
              inheritedInstanceId: inherited.instanceId,
            });
      const model =
        target.model ??
        (instanceId === inherited.instanceId && target.pool === undefined
          ? inherited.model
          : undefined);
      if (model === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass target.model from orchestrator_capabilities with this environmentId.",
        });
      }
      const inheritedOptions =
        instanceId === inherited.instanceId && model === inherited.model
          ? // Unset here stays unset there, where omitted options mean the ones saved there.
            (inherited.options ?? [])
          : undefined;
      // Only full access may pick an agent's own mode there, and the other side cannot see
      // that this thread already runs in one. Below that the task starts in the agent's default.
      const options =
        target.options ??
        (inheritedOptions === undefined ||
        (parent.thread.runtimeMode === "full-access" &&
          (yield* links.get(target.environmentId).pipe(
            Effect.map((link) => Option.getOrUndefined(link)?.access === "full-access"),
            Effect.orElseSucceed(() => false),
          )))
          ? inheritedOptions
          : withoutAgentModePicks(
              inheritedOptions,
              providerOptionDescriptors(
                (yield* providerRegistry.getProviders).find(
                  (provider) => provider.instanceId === instanceId,
                ),
              ),
            ));
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      // Managed cross-host supervision targets require explicit environmentId and projectId; fail closed if supervision state cannot be read.
      if (target.projectId === undefined && Option.isSome(leadSupervision)) {
        const managed = yield* leadSupervision.value
          .isManagedThread({ environmentId: hereId, threadId: parent.thread.id })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "target_required",
                  message: `Could not verify supervision state (${error.message}); provide explicit target.environmentId and target.projectId.`,
                }),
            ),
          );
        if (managed) {
          return yield* new OrchestratorMcpFailure({
            code: "target_required",
            message:
              "Managed cross-host targets require explicit target.environmentId and target.projectId.",
          });
        }
      }
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      );
      // One key for the launch there and the record here, so a retry finds both.
      // Both are scoped to the provider session, as every key a caller passes is:
      // the forwarder scopes the launch's, and the record's names it.
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const task = taskPrompt(input);
      const title = input.title ?? parent.thread.title;
      const launched = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_thread_launch, target.environmentId, {
          projectId,
          title,
          ...(target.pool !== undefined
            ? { pool: target.pool, model }
            : {
                modelSelection: {
                  instanceId,
                  model,
                  ...(options === undefined ? {} : { options }),
                },
                // An inherited instance was not named by the caller, so its pool there may place the task.
                ...(target.providerInstanceId === undefined
                  ? { poolStart: true }
                  : target.allowPoolFailover === true
                    ? { allowPoolFailover: true }
                    : {}),
              }),
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
          ...(interactionMode === undefined ? {} : { interactionMode }),
          // A remote worktree branches from the peer project's default branch, fetching only its configured remote.
          // Shared is explicit so the peer's own new-thread default (possibly worktree) does not apply.
          workspaceStrategy:
            input.isolation === "worktree"
              ? { type: "worktree" as const, startFromOrigin: true }
              : { type: "root" as const },
          message: task,
          clientRequestId: `delegate:${scope.thread.threadId}:${key}`,
          // The thread there shows it is this thread's subagent, with a way back.
          delegatedFrom: {
            environmentId: hereId,
            threadId: parent.thread.id,
            title: parent.thread.title,
          },
        })
        .pipe(
          Effect.catchIf(
            (error) =>
              input.isolation === "worktree" &&
              error.code === "invalid_request" &&
              error.message.includes("baseRef"),
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  'This linked environment does not yet support isolation "worktree" on delegate_task. Update the peer, omit isolation, or use t3_thread_launch with environmentId and an explicit workspaceStrategy.baseRef.',
              }),
          ),
        );
      const link = yield* links.get(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const remoteChild: OrchestrationV2RemoteTaskChild = {
        environmentId: target.environmentId,
        threadId: launched.threadId,
        label: link?.label ?? target.environmentId,
        title,
        ...(launched.runId === null ? {} : { runId: launched.runId }),
      };
      // An environment older than pools drops `pool` and `model` and starts on its default.
      if (
        target.pool !== undefined &&
        (launched.resolvedInstanceId === undefined || launched.modelSelection.model !== model)
      ) {
        yield* stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
          Effect.ignoreCause({ log: true }),
        );
        return yield* new OrchestratorMcpFailure({
          code: "provider_unavailable",
          message:
            "That environment does not support target.pool yet. Pass target.providerInstanceId there instead.",
        });
      }
      return yield* record(scope, {
        ...input,
        clientRequestId: key,
        parentRunId: parentRun.id,
        parentNodeId,
        modelSelection: launched.modelSelection,
        remoteChild,
      });
    },
  );

  const record: RemoteDelegation["Service"]["record"] = Effect.fn("RemoteDelegation.record")(
    function* (scope, input) {
      const { remoteChild } = input;
      const commandId = CommandId.make(
        `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(input.clientRequestId)}`,
      );
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId: scope.thread.threadId,
          parentRunId: input.parentRunId,
          parentNodeId: input.parentNodeId,
          task: taskPrompt(input),
          ...(input.title === undefined ? {} : { title: input.title }),
          // This task tracks an ordinary thread rather than a node in the parent run tree.
          driver: ProviderDriverKind.make("remote"),
          modelSelection: input.modelSelection,
          remoteChild,
          completionWake: input.mode === "wait" ? "settled_only" : "always",
        })
        .pipe(
          // The cause goes to the log; the caller learns only that recording failed.
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.record-failed", {
              parentThreadId: scope.thread.threadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to record the delegated task.",
              }),
          ),
          // Nothing here follows a thread the task was never recorded for, so stop it there.
          // A crash between the launch and this record still leaves it running there
          // until a retry with the same clientRequestId records it.
          Effect.tapError(() =>
            stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
              Effect.ignoreCause({ log: true }),
            ),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(scope.thread.threadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => task.remoteChild?.threadId === remoteChild.threadId)?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The delegated task was not recorded.",
        });
      }
      yield* followOne(scope.thread.threadId, taskId).pipe(Effect.forkIn(followers));
      return { taskId };
    },
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || (sent.delivery !== "started" && sent.delivery !== "queued"))
        return sent;
      const parentThreadId = scope.thread.threadId;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"], {
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
          includeLatestExecutedRun: true,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const finished = parent?.subagents.find((task) => isThere(task) && task.result !== null);
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        finished?.remoteChild === undefined ||
        finished.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
      );
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(finished.title === null ? {} : { title: finished.title }),
          driver: finished.driver,
          modelSelection: { instanceId: finished.providerInstanceId, model: finished.model },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: finished.remoteChild.label,
            runId: sent.runId,
          },
          completionWake: "always",
          ...(sent.delivery === "queued" ? { queued: true } : {}),
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.followup-record-failed", {
              parentThreadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  request.clientRequestId === undefined
                    ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                    : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
              }),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId)
                    ?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) return sent;
      yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
      return { ...sent, taskId };
    },
  );

  /**
   * Completes `task` with its local or remote child thread's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    {
      stoppedThere,
      stopCount,
      executedModel,
      mayStillBeRunning,
      resultRunId,
      settledRunId,
      remoteResultRunId,
    }: {
      readonly stoppedThere?: "ran-out" | "stopped" | undefined;
      readonly stopCount?: number | undefined;
      readonly executedModel?: string | undefined;
      readonly mayStillBeRunning?: boolean;
      readonly resultRunId?: RunId | undefined;
      readonly settledRunId?: RunId | undefined;
      readonly remoteResultRunId?: RunId | undefined;
    } = {},
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(executedModel === undefined ? {} : { executedModel }),
        ...(mayStillBeRunning ? { mayStillBeRunning: true } : {}),
        ...(resultRunId === undefined ? {} : { resultRunId }),
        ...(settledRunId === undefined ? {} : { settledRunId }),
        ...(remoteResultRunId === undefined ? {} : { remoteResultRunId }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Stops the task's local or remote child as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (the follower
   * sends one, each cancel its own), and each is recorded there once however often it is sent.
   */
  const stopThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) =>
    remote.environmentId === hereId
      ? stopLocal(scope, remote.threadId, key, reason)
      : forwarding
          .interruptThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            stop: true,
            ...(reason === undefined ? {} : { reason }),
            clientRequestId: `${key}:${remote.threadId}`,
          })
          .pipe(Effect.asVoid);

  const stopLocal = Effect.fn("RemoteDelegation.stopLocal")(function* (
    scope: ThreadScope,
    threadId: ThreadId,
    key: string,
    reason?: string,
    queuedRunId?: RunId,
  ) {
    const { thread: parent } = yield* threads
      .getThreadRecords(scope.thread.threadId, [])
      .pipe(Effect.mapError(localFailure));
    const { thread: child } = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(localFailure));
    yield* resolveRuntimeMode(parent.runtimeMode, child.runtimeMode);
    yield* resolveInteractionMode(parent.interactionMode, child.interactionMode);
    const commandId = CommandId.make(
      `command:local-task-stop:${encodeURIComponent(scope.requestNamespace)}:${encodeURIComponent(key)}:${threadId}`,
    );
    yield* threads
      .dispatch(
        queuedRunId === undefined
          ? {
              type: "thread.stop",
              commandId,
              threadId,
              ...(reason === undefined ? {} : { reason }),
            }
          : { type: "queued-run.cancel", commandId, threadId, runId: queuedRunId },
      )
      .pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parent.runtimeMode,
          interactionMode: parent.interactionMode,
        }),
        Effect.mapError(localFailure),
      );
    if (queuedRunId !== undefined) return;
    yield* threads.stopDelegatedTasks({ threadId, commandId, reason }).pipe(
      Effect.provideService(DispatchModeLimit, {
        runtimeMode: parent.runtimeMode,
        interactionMode: parent.interactionMode,
      }),
      Effect.mapError(localFailure),
    );
  });

  const waitThere = Effect.fn("RemoteDelegation.waitThere")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    timeoutMs: number,
    questionCursor?: string,
  ): Effect.fn.Return<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure> {
    const input = {
      threadId: remote.threadId,
      ...(remote.runId === undefined ? {} : { runId: remote.runId }),
      timeoutMs,
      untilDelegatedWorkSettled: true,
    };
    if (remote.environmentId !== hereId) {
      return yield* forwarding.waitForThread(scope, remote.environmentId, input, questionCursor);
    }
    const { thread } = yield* threads
      .getThreadRecords(remote.threadId, [])
      .pipe(Effect.mapError(localFailure));
    const waited = yield* threads
      .waitForThread({
        ...input,
        projectId: thread.projectId,
        ...(questionCursor === undefined ? {} : { questionCursor }),
      })
      .pipe(Effect.mapError(localFailure));
    return {
      threadId: remote.threadId,
      runId: waited.run?.id ?? null,
      status: waited.run === null ? "idle" : runOutcome(waited.run),
      timedOut: waited.timedOut,
      ...(waited.pendingQuestionRequestIds === undefined
        ? {}
        : { pendingQuestionRequestIds: waited.pendingQuestionRequestIds }),
      ...(waited.resultRun === undefined
        ? {}
        : {
            resultRun: { runId: waited.resultRun.id, status: runOutcome(waited.resultRun) },
          }),
    };
  });

  /**
   * Stops the task there. A follow-up whose run there is still queued shares the thread with
   * other runs, so only that run is cancelled, as is one too old to be listed that is not the
   * thread's active run; anything else is stopped as `stopThere` does.
   * A run whose status cannot be read fails the stop rather than stopping the whole thread.
   */
  const stopTaskThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) => {
    const runId = remote.runId;
    if (runId === undefined) return stopThere(scope, remote, key, reason);
    if (remote.environmentId === hereId) {
      return threads.getThreadRecords(remote.threadId, ["runs"], { runIds: [runId] }).pipe(
        Effect.mapError(localFailure),
        Effect.flatMap(({ runs }) =>
          stopLocal(
            scope,
            remote.threadId,
            key,
            reason,
            runs.some((run) => run.id === runId && run.status === "queued") ? runId : undefined,
          ),
        ),
      );
    }
    return forwarding
      .readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
      })
      .pipe(
        Effect.map(
          (read) =>
            read.recentRuns.find((run) => run.runId === runId)?.status === "queued" ||
            (read.thread.activeRunId !== runId &&
              !read.recentRuns.some((run) => run.runId === runId)),
        ),
        Effect.flatMap((runScoped) =>
          runScoped
            ? forwarding
                .interruptThread(scope, remote.environmentId, {
                  threadId: remote.threadId,
                  runId,
                  ...(reason === undefined ? {} : { reason }),
                  clientRequestId: `${key}:${remote.threadId}`,
                })
                .pipe(Effect.asVoid)
            : stopThere(scope, remote, key, reason),
        ),
      );
  };

  /**
   * Finds the last reply and error of `runId` on the task's thread there, newest page first.
   * Items are stored in run order, so the read ends at the result or at an earlier run's item.
   */
  const findNewestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    let run: OrchestratorMcpThreadRun | undefined;
    let olderRuns: ReadonlySet<RunId> = new Set();
    let seen = false;
    let oldest: OrchestratorMcpThreadTimelineItem | undefined;
    let beforePosition = Number.MAX_SAFE_INTEGER;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        beforePosition,
        // Only the newest page is likely to hold the result; a later one is read for its ids.
        ...(oldest === undefined
          ? { runLimit: 50, maxCharsPerItem: 20_000 }
          : { maxCharsPerItem: 1 }),
      });
      // Pages overlap by one item. Without it, a late item of an older run moved the positions.
      if (oldest !== undefined && !read.items.some((item) => item.itemId === oldest?.itemId)) {
        reply = undefined;
        seen = false;
        oldest = undefined;
        beforePosition = Number.MAX_SAFE_INTEGER;
        continue;
      }
      // Nothing is newer than the newest page, so this peer ignored the cursor and read forward.
      if (beforePosition === Number.MAX_SAFE_INTEGER && read.hasMore) return undefined;
      const current = read.recentRuns.find((candidate) => candidate.runId === runId);
      if (current !== undefined) {
        run = current;
        olderRuns = new Set(
          read.recentRuns
            .filter((candidate) => candidate.ordinal < current.ordinal)
            .map((candidate) => candidate.runId),
        );
      }
      const own = read.items.filter((item) => runId === null || item.runId === runId);
      reply ??= own.findLast((item) => item.type === "assistant_message");
      if (failed) error = own.findLast((item) => item.type === "error");
      if ((failed ? error : reply) !== undefined) break;
      // A steer can wait among another run's items, so a user message marks no boundary.
      const placed = read.items.filter(
        (item) => item.runId !== null && item.type !== "user_message",
      );
      seen ||= placed.some((item) => item.runId === runId);
      if (placed.some((item) => item.runId !== null && olderRuns.has(item.runId))) break;
      if (runId !== null && seen && placed[0] !== undefined && placed[0].runId !== runId) break;
      oldest = read.items[0];
      if (oldest === undefined || read.earlierPosition == null) break;
      // An item too large to share a page with the next one is stepped over instead.
      if (oldest.position + 1 < beforePosition) beforePosition = oldest.position + 1;
      else {
        beforePosition = oldest.position;
        oldest = undefined;
      }
    }
    return { reply, error, run };
  });

  /** The same for a peer too old to page backwards: scans the thread from its start. */
  const findOldestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
    probeSuccess: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    // Linked peers read newest first without a cursor, so this scan runs forward. It starts
    // after position 0, the message that started the thread, which no run's reply can precede;
    // older peers refuse -1.
    let afterPosition = 0;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: 50,
        // Keep the first and expected final activity pages whole. A result on a
        // middle page then needs an extra text read after the scan.
        maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
        afterPosition,
      });
      run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
      reply =
        read.items.findLast(
          (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
        ) ?? reply;
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && probeSuccess && !tailProbed) {
        tailProbed = true;
        const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          const tail = yield* forwarding.readThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20_000,
            afterPosition: tailPosition,
          });
          const tailReply = tail.items.findLast(
            (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
          );
          if (!tail.hasMore && tailReply !== undefined) {
            reply = tailReply;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    return { reply, error, run };
  });

  /**
   * The last reply `runId` gave on the task's thread there, which is its
   * result, read whole however long it is. A failed run prefers its error
   * from the activity view over an earlier reply, without taking another run's.
   * Led by a note when its provider reported running another model than it asked for.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    probeSuccess = true,
  ) {
    if (remote.environmentId === hereId) {
      const records = yield* threads
        .getThreadRecords(remote.threadId, ["runs", "messages", "turnItems", "providerTurns"], {
          messageRoles: ["assistant"],
          turnItemTypes: ["assistant_message", "error"],
          ...(runId === null
            ? {}
            : { runIds: [runId], messageRunIds: [runId], turnItemRunIds: [runId] }),
        })
        .pipe(Effect.mapError(localFailure));
      const run = ThreadManagement.latestRun(records);
      const { turnItems: openCards } = yield* threads
        .getThreadRecords(remote.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          turnItemStatuses: ["waiting"],
        })
        .pipe(Effect.mapError(localFailure));
      const openSecretCard = openCards.some(
        (item) =>
          item.type === "secret_request" &&
          item.providerInstanceId !== undefined &&
          item.secretStatus === "pending",
      );
      const result = run === undefined ? undefined : subagentResultForRun(records, run).text;
      const executedModel =
        run === undefined
          ? undefined
          : latestProviderTurnForAttempt(records.providerTurns, run.activeAttemptId)?.model;
      return {
        text:
          result !== undefined && openSecretCard
            ? `${result}\n\n${SECRET_REQUEST_OPEN_IN_TASK_NOTE}`
            : result,
        executedModel,
        mayStillBeRunning:
          run && (!isTerminal(run.status) || delegatedRunMayStillBeRunning(records, run)),
      };
    }
    const newestFirst = yield* findNewestFirst(scope, remote, runId, failed).pipe(
      Effect.catchIf(PeerForwarding.refusesBeforePosition, () => Effect.undefined),
    );
    const { run, error, ...found } =
      newestFirst ?? (yield* findOldestFirst(scope, remote, runId, failed, probeSuccess));
    const reply = error ?? found.reply;
    const executedModel = run?.executedModel ?? undefined;
    const mayStillBeRunning = run && (!isTerminal(run.status) || run.mayStillBeRunning === true);
    if (reply === undefined) return { text: undefined, executedModel, mayStillBeRunning };
    let text = reply.text ?? "";
    let textOffset = reply.textTruncated ? (reply.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        itemId: reply.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
        runLimit: 1,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return {
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      executedModel,
      mayStillBeRunning,
    };
  });

  /**
   * Whether the run whose result warned that it may still be running there is now known to
   * have settled, from one read of the thread's recent runs. A run it cannot name or find
   * there is not known to have settled.
   */
  const warnedRunSettled = Effect.fn("RemoteDelegation.warnedRunSettled")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const runId = remote.resultRunId;
    if (runId === undefined) return false;
    if (remote.environmentId === hereId) {
      const { runs, turnItems } = yield* threads
        .getThreadRecords(remote.threadId, ["runs", "turnItems"], {
          runIds: [runId],
          turnItemRunIds: [runId],
          turnItemTypes: ["error"],
        })
        .pipe(Effect.mapError(localFailure));
      const run = runs.find((candidate) => candidate.id === runId);
      if (run === undefined || !isTerminal(run.status)) return false;
      if (run.status !== "failed") return true;
      // Only the provider turns of its active attempt and of its failure decide it.
      const failedTurnId = latestRootProviderFailureItem(run, turnItems)?.providerTurnId ?? null;
      const providerTurns = yield* Effect.forEach(
        [
          { providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId] },
          { providerTurnIds: failedTurnId === null ? [] : [failedTurnId] },
        ],
        (filter) =>
          threads.getThreadRecords(remote.threadId, ["providerTurns"], filter).pipe(
            Effect.map((records) => records.providerTurns),
            Effect.mapError(localFailure),
          ),
      );
      return !delegatedRunMayStillBeRunning(
        { turnItems, providerTurns: providerTurns.flat() },
        run,
      );
    }
    // Only the activity view carries the failed run's errors that a dropped stream is read from.
    const read = yield* forwarding.readThread(scope, remote.environmentId, {
      threadId: remote.threadId,
      view: "activity",
      limit: 1,
      runLimit: 50,
      maxCharsPerItem: 1,
    });
    const run = read.recentRuns.find((candidate) => candidate.runId === runId);
    return run !== undefined && isTerminal(run.status) && run.mayStillBeRunning !== true;
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined || environmentId === hereId) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The delegated thread ended without a reply.)";

  const syncQuestions = Effect.fn("RemoteDelegation.syncQuestions")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    known: Set<RuntimeRequestId>,
    pending: readonly RuntimeRequestId[],
  ) {
    const prefix = remoteQuestionPrefix(taskId);
    for (const id of known) {
      if (pending.includes(id)) continue;
      const messageId = MessageId.make(`message:${prefix}${id}`);
      const { runs } = yield* threads.getThreadRecords(parentThreadId, ["runs"], {
        runForMessageId: messageId,
      });
      const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
      if (queued) {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${prefix}${id}`),
          threadId: parentThreadId,
          runId: queued.id,
        });
      }
      known.delete(id);
    }
    if (!pending.some((id) => !known.has(id))) return;
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (remote === undefined || task?.result !== null) return;
    if (remote.environmentId === hereId && Option.isSome(leadSupervision)) {
      const sup = yield* leadSupervision.value.getSupervisorForThread({
        environmentId: hereId,
        threadId: remote.threadId,
      });
      if (sup !== null) return;
    }
    for (const id of pending) {
      if (known.has(id)) continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) {
        known.add(id);
        continue;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${prefix}${id}`),
        threadId: parentThreadId,
        messageId: MessageId.make(`message:${prefix}${id}`),
        text: remoteQuestionNotice(taskId, remote.environmentId, remote.threadId, id),
        notification: {
          source: { kind: "delegated_task", taskIds: [taskId] },
          ...(task.runId === null ? {} : { sourceRunId: task.runId }),
          outcome: "updated",
          summary: "Delegated task has a question",
          threads: [
            {
              environmentId: remote.environmentId,
              threadId: remote.threadId,
              ...(remote.title === undefined ? {} : { title: remote.title }),
            },
          ],
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      known.add(id);
    }
  });

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId, questions).pipe(
        Effect.tap(noDefect),
        // `false` means it is still running there: follow again straight away.
        Effect.repeat({ while: (done) => !done }),
        Effect.catchTags({
          OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
            const reason = yield* finalReason(parentThreadId, taskId, error);
            if (reason === undefined) return yield* error;
            // Gone there, or no link to reach it by: nothing left to stop there.
            const { task } = yield* readTask(parentThreadId, taskId);
            const stopCount = task?.remoteChild?.stopCount;
            yield* complete(parentThreadId, taskId, "failed", reason, {
              stoppedThere: "stopped",
              stopCount,
            });
          }),
        }),
        Effect.tapError(() => noDefect),
        Effect.tapDefect(() =>
          Effect.sync(() => {
            defects += 1;
          }),
        ),
        failOnDefect,
        Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly.`;
              yield* complete(parentThreadId, taskId, "failed", result, {
                mayStillBeRunning: true,
              });
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.andThen(() =>
          syncQuestions(parentThreadId, taskId, questions, []).pipe(
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.ignoreCause({ log: true }),
      );
    });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key = remote.runId === undefined ? count : `${count}:${remote.runId}`;
        yield* stopTaskThere(scope, remote, key).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) =>
            Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }),
          ),
        );
        // Whether or not the stop got there, a run that may still be running there keeps its
        // warning, and the stop stays owed for the next start here, until that run has settled.
        const warned = task.mayStillBeRunning === true;
        if (
          warned &&
          !(yield* warnedRunSettled(scope, remote).pipe(Effect.orElseSucceed(() => false)))
        )
          return true;
        yield* complete(parentThreadId, taskId, terminalStatus(task.status), task.result, {
          stoppedThere: "stopped",
          stopCount: remote.stopCount,
          settledRunId: warned ? remote.resultRunId : undefined,
        });
        return yield* settled(parentThreadId, taskId);
      }
      return true;
    }
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const pending = task.status === "pending";
    // A wait there ends only with the run, so a queued one is looked at again soon to see it start.
    const waited = yield* waitThere(
      scope,
      remote,
      pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
      canonicalJsonDigest([...questions].toSorted()),
    ).pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    if (waited.pendingQuestionRequestIds !== undefined) {
      yield* syncQuestions(parentThreadId, taskId, questions, waited.pendingQuestionRequestIds);
    }
    if (waited.timedOut || waited.pendingQuestionRequestIds !== undefined) {
      if (pending && waited.status !== "queued") {
        yield* threads
          .dispatch({
            type: "delegated_task.remote.start",
            commandId: CommandId.make(`command:remote-task-start:${taskId}`),
            parentThreadId,
            taskId,
          })
          .pipe(
            // A result or a cancel recorded meanwhile ended it here first.
            Effect.catch((error) =>
              readTask(parentThreadId, taskId).pipe(
                Effect.flatMap(({ task }) =>
                  task?.status !== "pending" ? Effect.void : Effect.fail(error),
                ),
              ),
            ),
          );
      }
      return false;
    }
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The delegated thread has no run to follow.",
        { stoppedThere: "ran-out" },
      );
      return yield* settled(parentThreadId, taskId);
    }
    if (!isTerminal(waited.status)) return false;
    // A peer without `runScopedThreadWait` names the thread's latest answer, which may be another
    // open follow-up's run or its restart, and no run id here names a restart. While another task
    // shares the thread, this task's answer is then its own run's latest restart, the one waited on.
    const sharedThread =
      remote.environmentId !== hereId &&
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      )) &&
      // A lookup that fails is retried with the wait rather than read as an older peer.
      !(yield* links
        .resolve(remote.environmentId)
        .pipe(Effect.map((peer) => peer.capabilities.runScopedThreadWait === true)));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    // Promoting queued sends can give several tasks one answer. Serialize only that answer
    // through the first commit so late followers (including after restart) can reuse it.
    const { environmentId, threadId } = remote;
    const { runId, status } = resultRun;
    yield* resultLocks.withLock(
      canonicalJsonDigest([parentThreadId, environmentId, threadId, runId]),
      Effect.gen(function* () {
        const {
          subagents: [owner],
        } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentRemoteResult: { environmentId, threadId, runId },
        });
        const reply =
          owner?.result == null
            ? yield* lastReply(scope, remote, runId, status === "failed", status === "completed")
            : {
                text: owner.result,
                executedModel: owner.executedModel,
                mayStillBeRunning: owner.mayStillBeRunning === true,
              };
        yield* complete(parentThreadId, taskId, terminalStatus(status), reply.text ?? noReply, {
          stoppedThere: reply.mayStillBeRunning ? undefined : "ran-out",
          executedModel: reply.executedModel,
          mayStillBeRunning: reply.mayStillBeRunning === true,
          resultRunId: runId,
          remoteResultRunId: runId,
        });
      }),
    );
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<
    NodeId,
    { again: boolean; readonly questions: Set<RuntimeRequestId> }
  >();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions = new Set<RuntimeRequestId>(),
  ) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        for (const id of questions) running.questions.add(id);
        running.again = true;
        return Effect.void;
      }
      const state = { again: false, questions: new Set(questions) };
      following.set(taskId, state);
      return follow(parentThreadId, taskId, state.questions).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      const there = followScope(scope.thread, remote);
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      if (task.result !== null) {
        const confirmed =
          task.mayStillBeRunning !== true ? Effect.succeed(true) : warnedRunSettled(there, remote);
        // Best effort: the result stands whether or not the stop gets there.
        yield* stopThere(there, remote, key, reason).pipe(
          Effect.andThen(
            complete(task.threadId, task.id, terminalStatus(task.status), task.result, {
              stoppedThere: "stopped",
              stopCount: remote.stopCount,
              settledRunId: task.mayStillBeRunning === true ? remote.resultRunId : undefined,
            }).pipe(Effect.when(confirmed)),
          ),
          Effect.ignoreCause({ log: true }),
        );
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = yield* stopTaskThere(there, remote, key, reason).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        {
          stoppedThere: unstopped === undefined ? "stopped" : undefined,
          stopCount: remote.stopCount,
        },
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId: task.id, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const readRun = Effect.fn("RemoteDelegation.readRun")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      return read.recentRuns.find((run) => run.runId === remote.runId) ?? null;
    },
    Effect.orElseSucceed(() => null),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // Local wakes can record a task directly; follow it after the commit. Also restart
        // finished followers when a Stop here marks a stop owed there.
        yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
          event.type === "subagent.updated" &&
          (event.payload.remoteChild?.stoppedThere === false ||
            (event.payload.remoteChild?.environmentId === hereId && event.payload.result === null))
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        yield* Effect.forEach(
          Map.groupBy(open, (task) => task.parentThreadId),
          Effect.fn("RemoteDelegation.recoverParent")(function* ([parentThreadId, tasks]) {
            // An answer while this server was down must also withdraw the queued wake.
            const { runs } = yield* threads
              .getThreadRecords(parentThreadId, ["runs"], {
                runStatuses: ["queued"],
              })
              .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
            const prefix = REMOTE_QUESTION_MESSAGE_PREFIX;
            const queued = new Map<string, Set<RuntimeRequestId>>();
            for (const { userMessageId } of runs) {
              if (!userMessageId?.startsWith(prefix)) continue;
              const separator = userMessageId.indexOf(":", prefix.length);
              if (separator < 0) continue;
              const key = userMessageId.slice(prefix.length, separator);
              const id = userMessageId.slice(separator + 1);
              if (!id.trim()) continue;
              const ids = queued.get(key) ?? new Set<RuntimeRequestId>();
              ids.add(RuntimeRequestId.make(id));
              queued.set(key, ids);
            }
            yield* Effect.forEach(
              tasks,
              ({ taskId }) =>
                followOne(parentThreadId, taskId, queued.get(encodeURIComponent(taskId))),
              { concurrency: "unbounded", discard: true },
            );
          }),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({ delegate, record, followUp, cancel, readRun, start });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
