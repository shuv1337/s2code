// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash stable notification identities synchronously before the outbox write.
import * as NodeCrypto from "node:crypto";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import {
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { IosPushAlertData, type IosPushRegistration } from "@t3tools/contracts/iosPush";
import { MAX_DIRECT_IOS_PUSH_CLAIMS } from "@t3tools/contracts/relay";
import {
  projectThreadAwarenessV2,
  subagentUserWait,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { hashIosPushClaim } from "@t3tools/shared/iosPushClaim";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { REUSABLE_DEV_SESSION_PREFIX } from "../auth/ReusableDevAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import {
  ProjectionStoreV2,
  type AgentAwarenessThread,
} from "../orchestration-v2/ProjectionStore.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { forkParked } from "../serverActivation.ts";
import * as ApnsClient from "./ApnsClient.ts";
import { IosPushConfig } from "./config.ts";
import * as Store from "./Store.ts";

const confirmationMs = 5_000;
const waitTtlMs = 15 * 60_000;
const runTtlMs = 60 * 60_000;
const idleMs = 60_000;

const copy = {
  approval: "An agent needs your approval.",
  input: "An agent is waiting for your input.",
  completion: "An agent finished its run.",
  failure: "An agent run failed.",
} satisfies Record<Store.Kind, string>;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
// Claims cover a child's runtime request only; background-task and side-chat waits stay relay-only.
const subagentAwaitsUser = (thread: Parameters<typeof subagentUserWait>[0]) => {
  const wait = subagentUserWait(thread);
  return wait !== null && wait.id === thread.pendingRuntimeRequest?.id;
};
const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeAlert = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      aps: Schema.Struct({
        alert: Schema.Struct({ title: Schema.String, body: Schema.String }),
        badge: Schema.Literal(1),
      }),
      body: IosPushAlertData,
    }),
  ),
);

class IosPushUnavailable extends Schema.TaggedError<IosPushUnavailable>()(
  "IosPushUnavailable",
  {},
) {}

class IosPushForbidden extends Schema.TaggedError<IosPushForbidden>()("IosPushForbidden", {
  reason: Schema.Literals(["session", "topic", "installation"]),
}) {}

class IosPushStorageError extends Schema.TaggedError<IosPushStorageError>()("IosPushStorageError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not update the iOS push registration.";
  }
}

type RegistrationError = IosPushForbidden | IosPushUnavailable | IosPushStorageError;
const mapStorageError = Effect.mapError((cause: unknown) => new IosPushStorageError({ cause }));

export interface ClaimEvent {
  readonly kind: Store.Kind;
  readonly occurredAt: DateTime.Utc;
}

function eligibleAlertExpiry(kind: Store.Kind, occurredAt: number, startedAt: number, now: number) {
  const expiresAt = occurredAt + (kind === "approval" || kind === "input" ? waitTtlMs : runTtlMs);
  return occurredAt >= startedAt && !ApnsClient.isExpired(expiresAt, now) ? expiresAt : null;
}

function deviceRoute(device: Store.Device) {
  return { topic: device.topic, apsEnvironment: device.aps_environment };
}

function registrationKey(device: Store.Device) {
  return JSON.stringify([
    device.session_id,
    device.token,
    device.topic,
    device.aps_environment,
    device.updated_at,
  ]);
}

export class IosPush extends Context.Service<
  IosPush,
  {
    readonly register: (
      principal: EnvironmentSessionPrincipalShape,
      installationId: string,
      input: IosPushRegistration,
    ) => Effect.Effect<void, RegistrationError>;
    readonly remove: (
      principal: EnvironmentSessionPrincipalShape,
      installationId: string,
    ) => Effect.Effect<void, RegistrationError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly claimFor: (event: ClaimEvent | null) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/iosPush/IosPush") {}

function isPushPrincipal(sessionId: string, subject: string) {
  return (
    !sessionId.startsWith(REUSABLE_DEV_SESSION_PREFIX) &&
    subject !== "reusable-dev-token" &&
    subject !== "reusable-dev-token-child" &&
    subject !== "mcp-client" &&
    subject !== "watch-client"
  );
}

function isVisible(shell: AgentAwarenessThread | null): shell is AgentAwarenessThread {
  return shell !== null && shell.archivedAt === null;
}

function eventHoldsCompletion(
  event: OrchestrationV2DomainEvent,
  source: AgentAwarenessThread,
): boolean {
  if (event.type === "subagent.updated") {
    return isOrchestrationV2WorkActive(event.payload.status);
  }
  if (source.latestRunId === null) return false;
  const latestRun = { id: source.latestRunId, ordinal: 1, status: "completed" as const };
  const tasks =
    event.type === "provider-thread.updated"
      ? derivePendingBackgroundWork({
          latestRun,
          providerThreads: [event.payload],
          turnItems: [],
        })
      : event.type === "thread.pull-request-synced"
        ? derivePendingBackgroundWork({
            latestRun,
            providerThreads: [],
            turnItems: [],
            pullRequests: event.payload.pullRequests,
          })
        : event.type === "turn-item.updated"
          ? derivePendingBackgroundWork({
              latestRun,
              providerThreads: [],
              turnItems: [event.payload],
            })
          : [];
  return (
    backgroundWorkHoldsCompletion(tasks) ||
    monitorHoldsWakeCompletion({
      latestRunBackgroundWake: source.latestRunBackgroundWake,
      pendingBackgroundTasks: tasks,
    })
  );
}

const make = Effect.gen(function* () {
  const config = yield* IosPushConfig;
  const store = yield* Store.make;
  const apns = yield* ApnsClient.ApnsClient;
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const sessionStore = yield* SessionStore.SessionStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ProjectionStoreV2;
  const events = yield* EventSink.EventSinkV2;
  const wake = yield* Queue.dropping<void>(1);
  const environmentId = yield* environment.getEnvironmentId;
  const rejectedRegistrations = new Map<string, string>();
  let observerStartedAt: number | undefined;

  // Use SessionStore's persisted rows: its connected-client view can include expired websocket sessions.
  const hasActiveSession = Effect.fn("IosPush.hasActiveSession")(function* (
    sessionId: EnvironmentSessionPrincipalShape["sessionId"],
  ) {
    const session = (yield* sessions.getById({ sessionId })).valueOrUndefined;
    return (
      session !== undefined &&
      session.revokedAt === null &&
      session.expiresAt.epochMilliseconds > (yield* Clock.currentTimeMillis) &&
      isPushPrincipal(sessionId, session.subject) &&
      session.scopes.includes(AuthOrchestrationReadScope)
    );
  });

  const deviceCanClaim = (device: Store.Device) =>
    apns.canClaim(deviceRoute(device)) &&
    rejectedRegistrations.get(device.installation_id) !== registrationKey(device);

  const claimFor = Effect.fn("IosPush.claimFor")(
    function* (event: ClaimEvent | null) {
      if (event === null || config === null || observerStartedAt === undefined) return [];
      const expiresAt = eligibleAlertExpiry(
        event.kind,
        event.occurredAt.epochMilliseconds,
        observerStartedAt,
        yield* Clock.currentTimeMillis,
      );
      if (expiresAt === null) return [];
      const devices = yield* store.listSubscribedDevices(DateTime.formatIso(event.occurredAt));
      const candidates = new Map<string, Store.Device>();
      for (const device of devices) {
        if (!deviceCanClaim(device) || !(yield* hasActiveSession(device.session_id))) continue;
        candidates.set(hashIosPushClaim(device.token), device);
        if (candidates.size === MAX_DIRECT_IOS_PUSH_CLAIMS) break;
      }
      if (ApnsClient.isExpired(expiresAt, yield* Clock.currentTimeMillis)) return [];
      return [...candidates].flatMap(([hash, device]) => (deviceCanClaim(device) ? [hash] : []));
    },
    Effect.orElseSucceed(() => []),
  );

  const authorize = Effect.fn("IosPush.authorize")(function* (
    principal: EnvironmentSessionPrincipalShape,
  ) {
    if (
      !isPushPrincipal(principal.sessionId, principal.subject) ||
      !principal.scopes.has(AuthOrchestrationReadScope) ||
      !(yield* hasActiveSession(principal.sessionId).pipe(mapStorageError))
    ) {
      return yield* new IosPushForbidden({ reason: "session" });
    }
  });

  const pruneSession = Effect.fn("IosPush.pruneSession")(function* (
    sessionId: EnvironmentSessionPrincipalShape["sessionId"],
    now: string,
  ) {
    const removed = yield* store.pruneSession(sessionId, now);
    for (const device of removed) rejectedRegistrations.delete(device.installation_id);
  });

  const reclaimInactiveOwner = Effect.fn("IosPush.reclaimInactiveOwner")(function* (
    installationId: string,
    callerSessionId: EnvironmentSessionPrincipalShape["sessionId"],
    now: string,
  ) {
    const existing = yield* store.readDevice(installationId).pipe(mapStorageError);
    if (existing === undefined || existing.session_id === callerSessionId) return true;
    if (yield* hasActiveSession(existing.session_id).pipe(mapStorageError)) return false;
    yield* pruneSession(existing.session_id, now).pipe(mapStorageError);
    return true;
  });

  const register = Effect.fn("IosPush.register")(function* (
    principal: EnvironmentSessionPrincipalShape,
    installationId: string,
    input: IosPushRegistration,
  ) {
    if (config === null) return yield* new IosPushUnavailable();
    yield* authorize(principal);
    if (!config.topics.has(input.topic)) return yield* new IosPushForbidden({ reason: "topic" });
    const now = iso(yield* Clock.currentTimeMillis);
    const registered = yield* store
      .register(installationId, principal.sessionId, input, now)
      .pipe(mapStorageError);
    if (
      !registered &&
      (!(yield* reclaimInactiveOwner(installationId, principal.sessionId, now)) ||
        !(yield* store
          .register(installationId, principal.sessionId, input, now)
          .pipe(mapStorageError)))
    ) {
      return yield* new IosPushForbidden({ reason: "installation" });
    }
    rejectedRegistrations.delete(installationId);
  });

  const remove = Effect.fn("IosPush.remove")(function* (
    principal: EnvironmentSessionPrincipalShape,
    installationId: string,
  ) {
    if (config === null) return yield* new IosPushUnavailable();
    yield* authorize(principal);
    const now = iso(yield* Clock.currentTimeMillis);
    const removed = yield* store
      .remove(installationId, principal.sessionId, now)
      .pipe(mapStorageError);
    if (
      !removed &&
      (!(yield* reclaimInactiveOwner(installationId, principal.sessionId, now)) ||
        !(yield* store.remove(installationId, principal.sessionId, now).pipe(mapStorageError)))
    ) {
      return yield* new IosPushForbidden({ reason: "installation" });
    }
    rejectedRegistrations.delete(installationId);
  });

  const readShell = Effect.fn("IosPush.readShell")(function* (id: ThreadId) {
    return (yield* threads.getAgentAwarenessSnapshot(id)).threads[0] ?? null;
  });

  const listedParent = Effect.fn("IosPush.listedParent")(function* (source: AgentAwarenessThread) {
    let shell = source;
    const seen = new Set([source.id]);
    while (!isListedThreadLineage(shell.lineage)) {
      const parentId = shell.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      const parent = yield* readShell(parentId);
      if (!isVisible(parent)) return null;
      shell = parent;
    }
    return shell;
  });

  const hasChildWait = Effect.fn("IosPush.hasChildWait")(function* (threadId: ThreadId) {
    const seen = new Set([threadId]);
    const remaining = [threadId];
    while (remaining.length > 0) {
      const parentId = remaining.pop()!;
      for (const id of yield* threads.listAppOwnedChildThreadIds(parentId)) {
        if (seen.has(id)) continue;
        seen.add(id);
        const child = yield* readShell(id);
        if (!isVisible(child)) continue;
        if (subagentAwaitsUser(child)) return true;
        remaining.push(id);
      }
    }
    return false;
  });

  const observe = Effect.fn("IosPush.observe")(function* (
    event: OrchestrationV2DomainEvent,
    startedAt: number,
  ) {
    if (event.occurredAt.epochMilliseconds < startedAt) return;
    const run =
      event.type === "run.updated" &&
      (event.payload.status === "completed" || event.payload.status === "failed")
        ? event.payload
        : null;
    const waitChanged =
      event.type === "runtime-request.updated" ||
      (event.type === "turn-item.updated" &&
        event.payload.nodeId !== null &&
        turnItemCanChangeUserWait(event.payload));
    const holdChanged =
      event.type === "provider-thread.updated" ||
      event.type === "thread.pull-request-synced" ||
      event.type === "subagent.updated" ||
      (event.type === "turn-item.updated" &&
        (event.payload.type === "command_execution" ||
          event.payload.type === "dynamic_tool" ||
          event.payload.type === "subagent"));
    if (run === null && !waitChanged && !holdChanged && event.type !== "run.updated") return;

    const sourceThreadId =
      event.type === "provider-thread.updated"
        ? (event.payload.appThreadId ?? event.threadId)
        : event.threadId;
    const source = yield* readShell(sourceThreadId);
    if (!isVisible(source)) return;
    const target = yield* listedParent(source);
    if (target === null) return;
    const now = yield* Clock.currentTimeMillis;
    const listedHold =
      source.id === target.id &&
      holdChanged &&
      (eventHoldsCompletion(event, source) ||
        (() => {
          const awareness = projectThreadAwarenessV2({
            environmentId,
            project: { title: "" },
            thread: { ...source, settledOverride: null },
          });
          return (
            awareness !== null && awareness.phase !== "completed" && awareness.phase !== "failed"
          );
        })());
    if (
      waitChanged ||
      (source.id !== target.id && event.type === "run.updated" && subagentAwaitsUser(source))
    ) {
      yield* store.resetConfirmation(target.id, iso(now));
    } else if (listedHold) {
      yield* store.resetConfirmation(target.id, iso(now), "completion");
    }
    if (run === null && !waitChanged) return;

    let kind: Store.Kind;
    let subjectId: string;
    let occurredAt: number;
    let confirming = true;
    if (run !== null) {
      if (source.latestRunId !== run.id || !isListedThreadLineage(source.lineage)) return;
      kind = run.status === "failed" ? "failure" : "completion";
      subjectId = run.id;
      occurredAt = (run.completedAt ?? event.occurredAt).epochMilliseconds;
      const awareness = projectThreadAwarenessV2({
        environmentId,
        project: { title: "" },
        thread: source,
      });
      if (awareness === null) return;
      confirming =
        awareness.phase === (kind === "completion" ? "completed" : "failed") &&
        !(yield* hasChildWait(source.id));
    } else {
      const pending = source.pendingRuntimeRequest;
      if (pending === null || pending.kind === "auth_refresh") return;
      if (!isListedThreadLineage(source.lineage) && !subagentAwaitsUser(source)) return;
      kind = pending.kind === "user_input" ? "input" : "approval";
      subjectId = pending.id;
      occurredAt = pending.createdAt.epochMilliseconds;
    }
    const runId =
      run?.id ?? (source.id === target.id ? (source.activeRunId ?? undefined) : undefined);
    const expiresAt = eligibleAlertExpiry(kind, occurredAt, startedAt, now);
    if (expiresAt === null) return;

    const identity = yield* encodeIdentity([
      environmentId,
      source.id,
      run === null ? "request" : "run",
      subjectId,
    ]);
    const notificationId = NodeCrypto.createHash("sha256").update(identity).digest("hex");
    const added = yield* store.enqueue({
      threadId: source.id,
      kind,
      subjectId,
      ...(runId === undefined ? {} : { runId }),
      data: {
        v: 1,
        notificationId,
        environmentId,
        threadId: target.id,
        ...(runId === undefined ? {} : { runId }),
      },
      confirming,
      occurredAt: iso(occurredAt),
      nextAttemptAt: iso(now + (run === null ? 0 : confirmationMs)),
      expiresAt: iso(expiresAt),
      now: iso(now),
    });
    if (added) yield* Queue.offer(wake, undefined);
  });

  const currentAlert = Effect.fn("IosPush.currentAlert")(function* (
    job: Store.OutboxJob,
    targetId: ThreadId,
  ) {
    const source = yield* readShell(job.thread_id);
    if (!isVisible(source)) return { state: "cancelled" } as const;
    if (job.kind === "approval" || job.kind === "input") {
      const pending = source.pendingRuntimeRequest;
      if (
        pending?.id !== job.subject_id ||
        pending.kind === "auth_refresh" ||
        (pending.kind === "user_input") !== (job.kind === "input") ||
        (source.id !== targetId && !subagentAwaitsUser(source))
      )
        return { state: "cancelled" } as const;
      const target = yield* listedParent(source);
      if (target?.id !== targetId) return { state: "cancelled" } as const;
      return { state: "ready", title: target.title } as const;
    }

    if (
      source.latestRunId !== job.subject_id ||
      source.status !== (job.kind === "completion" ? "completed" : "failed")
    ) {
      return { state: "cancelled" } as const;
    }
    const completedAt = source.latestRunCompletedAt?.epochMilliseconds;
    if (
      job.kind === "completion" &&
      completedAt !== undefined &&
      (source.snoozedAt?.epochMilliseconds ?? 0) <= completedAt &&
      isSnoozed(source, completedAt)
    ) {
      return { state: "cancelled" } as const;
    }
    const expectedPhase = job.kind === "completion" ? "completed" : "failed";
    const awareness = projectThreadAwarenessV2({
      environmentId,
      project: { title: "" },
      // Bypass settlement only for a completion already under confirmation; settling during a hold cancels it.
      thread:
        job.kind === "completion" && job.confirming === 1
          ? { ...source, settledOverride: null }
          : source,
    });
    if (awareness === null) return { state: "cancelled" } as const;
    if (awareness.phase !== expectedPhase || (yield* hasChildWait(source.id))) {
      return { state: "held" } as const;
    }
    if (job.confirming === 0) {
      return { state: "confirm" } as const;
    }
    return { state: "ready", title: source.title } as const;
  });

  const deliver = Effect.fn("IosPush.deliver")(function* (job: Store.OutboxJob, now: number) {
    const expiresAt = Date.parse(job.expires_at);
    const update = (
      state: "pending" | "cancelled" | "delivered" | "failed",
      delay = 0,
      attempts = job.attempts,
      confirming?: boolean,
    ) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((updatedAt) =>
          store.update(
            job,
            state,
            attempts,
            iso(Math.min(updatedAt + delay, expiresAt)),
            iso(updatedAt),
            confirming,
          ),
        ),
      );
    const data = Store.decodePayload(job.payload_json).valueOrUndefined;
    if (
      data === undefined ||
      data.body.environmentId !== environmentId ||
      ApnsClient.isExpired(expiresAt, now)
    ) {
      return yield* update("cancelled");
    }

    const alert = yield* currentAlert(job, data.body.threadId);
    if (alert.state === "held")
      return yield* update("pending", confirmationMs, job.attempts, false);
    if (alert.state === "confirm")
      return yield* update("pending", confirmationMs, job.attempts, true);
    if (alert.state === "cancelled") return yield* update("cancelled");

    const device = yield* store.readPendingDevice(job);
    if (device === undefined) return yield* update("cancelled");
    if (!(yield* hasActiveSession(device.session_id))) {
      return yield* pruneSession(device.session_id, iso(now));
    }
    if (
      !config?.topics.has(device.topic) ||
      !Store.decodeTriggers(device.triggers_json).valueOrUndefined?.[job.kind]
    ) {
      return yield* update("cancelled");
    }

    const result = yield* apns.send({
      token: device.token,
      ...deviceRoute(device),
      notificationId: data.body.notificationId,
      expiresAt,
      payload: yield* encodeAlert({
        aps: {
          alert: {
            title:
              device.preview === "title"
                ? Array.from(alert.title).slice(0, 160).join("")
                : "S2Code",
            body: copy[job.kind],
          },
          badge: 1,
        },
        body: data.body,
      }),
    });
    if (
      (result.kind === "unregistered" || result.kind === "bad-device-token") &&
      result.invalidatedAt !== undefined &&
      result.invalidatedAt <= 8.64e15
    ) {
      const removed = yield* store.pruneToken(
        job,
        device,
        iso(result.invalidatedAt),
        iso(yield* Clock.currentTimeMillis),
      );
      if (removed) rejectedRegistrations.delete(device.installation_id);
      return;
    }
    if (result.kind === "delivered") {
      rejectedRegistrations.delete(device.installation_id);
    } else if (
      result.kind === "unregistered" ||
      result.kind === "bad-device-token" ||
      result.kind === "device-rejected" ||
      result.kind === "permanent"
    ) {
      // The registration can be removed or replaced while the send is in flight.
      const current = yield* store.readDevice(device.installation_id);
      const key = registrationKey(device);
      if (current !== undefined && registrationKey(current) === key) {
        rejectedRegistrations.set(device.installation_id, key);
      }
    }
    const attempts = job.attempts + 1;
    if (result.kind === "retry" || result.kind === "throttled")
      return yield* update("pending", Math.min(1_000 * 2 ** job.attempts, idleMs), attempts);
    yield* update(result.kind === "delivered" ? "delivered" : "failed", 0, attempts);
  });

  const drain = Effect.fn("IosPush.drain")(function* () {
    let lastSweep = -Infinity;
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      if (now - lastSweep >= idleMs) {
        yield* store.sweepExpired(iso(now));
        lastSweep = now;
      }
      const job = yield* store.next;
      const dueIn =
        job === undefined ? idleMs : Math.min(Date.parse(job.next_attempt_at) - now, idleMs);
      if (job === undefined || dueIn > 0) {
        yield* Effect.race(Effect.sleep(dueIn), Queue.take(wake));
      } else {
        yield* deliver(job, now);
      }
    }
  });

  const start = Effect.fn("IosPush.start")(function* () {
    if (config === null) return;
    const startedAt = yield* Clock.currentTimeMillis;
    // Startup imports/recovery ran already. Capture the post-recovery boundary once without
    // failing startup; if that read fails, catch up from sequence 0 filtered by startedAt.
    let cursor = yield* events
      .latestSequence()
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(
                "iOS push observer could not read initial sequence; catching up from startup time.",
                { reason: cause.reasons[0]?._tag ?? "unknown" },
              ).pipe(Effect.as(0)),
        ),
      );
    const observeLive = Effect.suspend(() =>
      Stream.runForEach(events.stream({ afterSequence: cursor }), ({ event, sequence }) =>
        observe(event, startedAt).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              cursor = sequence;
            }),
          ),
        ),
      ),
    );
    const keepRunning = <E, R>(work: Effect.Effect<void, E, R>, message: string) =>
      Effect.forever(
        work.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning(message, { reason: cause.reasons[0]?._tag ?? "unknown" }).pipe(
                Effect.andThen(Effect.sleep("5 seconds")),
              ),
          ),
        ),
      );
    yield* forkParked(keepRunning(observeLive, "iOS push observer will retry."));
    observerStartedAt = startedAt;
    yield* forkParked(keepRunning(drain(), "iOS push delivery worker will retry."));
    yield* forkParked(
      keepRunning(
        Stream.runForEach(sessionStore.streamChanges, (change) =>
          change.type === "clientRemoved"
            ? Effect.gen(function* () {
                if (!(yield* hasActiveSession(change.sessionId))) {
                  yield* pruneSession(change.sessionId, iso(yield* Clock.currentTimeMillis));
                }
              })
            : Effect.void,
        ),
        "iOS push session cleanup will retry.",
      ),
    );
  });

  return IosPush.of({ register, remove, claimFor, start });
});

export const layer = Layer.effect(IosPush, make);
