import {
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as DeviceService from "../device/DeviceService.ts";
import { forkParked } from "../serverActivation.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";
import { threadHasQueuedTurnStart } from "./ThreadSettlementService.ts";

type Check = { readonly threadId: ThreadId; readonly mode: "lifecycle" | "delegated-terminal" };

export const make = Effect.gen(function* () {
  const devices = yield* DeviceService.DeviceService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;

  const shouldReleaseThread = Effect.fn("DeviceSessionReconciler.shouldReleaseThread")(
    function* ({ threadId, mode }: Check) {
      const shell = yield* projections.getThreadShell(threadId);
      if (
        !shell ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        shell.settledOverride === "settled"
      )
        return true;
      if (
        mode === "lifecycle" ||
        !isDelegatedAppThread(shell) ||
        shell.activeRunId !== null ||
        shell.pendingRuntimeRequest !== null ||
        backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
        threadHasQueuedTurnStart(shell, yield* Clock.currentTimeMillis)
      )
        return false;
      const { runs, subagents } = yield* projections.getThreadRecords(
        threadId,
        ["runs", "subagents"],
        {
          runStatuses: ["queued"],
          includeLatestRun: true,
          omitSettledSubagents: true,
        },
      );
      if (
        runs.some((run) => !isTerminalRunStatus(run.status)) ||
        subagents.some((task) => isOrchestrationV2WorkActive(task.status))
      )
        return false;
      return !(yield* outbox.hasUnsettledEffect(threadId, "provider-runtime.continue"));
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not check whether to release thread device sessions", {
            threadId,
          }).pipe(Effect.as(false)),
        ),
      ),
  );

  const check = ({ threadId, mode }: Check) =>
    devices.releaseThreadSessionsIf(threadId, shouldReleaseThread({ threadId, mode }));
  const worker = yield* makeDrainableWorker((item: Check | "sweep") => {
    if (item !== "sweep") return check(item);
    return Effect.gen(function* () {
      const threads = new Set((yield* devices.state).sessions.map((session) => session.threadId));
      for (const threadId of threads) yield* check({ threadId, mode: "delegated-terminal" });
      yield* devices.reconcileRunningHosts;
    });
  });
  const enqueue = (threadId: ThreadId, mode: Check["mode"]) =>
    devices
      .sessionsForThread(threadId)
      .pipe(
        Effect.flatMap((sessions) =>
          sessions.length ? worker.enqueue({ threadId, mode }) : Effect.void,
        ),
      );
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      switch (event.type) {
        case "thread.settled":
        case "thread.archived":
        case "thread.deleted":
          return enqueue(event.threadId, "lifecycle");
        case "run.updated":
          return isTerminalRunStatus(event.payload.status)
            ? enqueue(event.threadId, "delegated-terminal")
            : Effect.void;
        case "subagent.updated":
          return event.payload.childThreadId && !isOrchestrationV2WorkActive(event.payload.status)
            ? enqueue(event.payload.childThreadId, "delegated-terminal")
            : Effect.void;
        default:
          return Effect.void;
      }
    }),
  );
  yield* forkParked(
    worker
      .enqueue("sweep")
      .pipe(Effect.andThen(worker.drain), Effect.schedule(Schedule.spaced("5 minutes"))),
  );
  return { drain: worker.drain };
});
