import type { AuthSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IosPushAlertData,
  IosPushTriggers,
  type IosPushRegistration,
} from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const TriggersJson = Schema.fromJsonString(IosPushTriggers);
const StoredPayloadJson = Schema.fromJsonString(Schema.Struct({ body: IosPushAlertData }));
const encodeTriggers = Schema.encodeEffect(TriggersJson);
const encodePayload = Schema.encodeEffect(StoredPayloadJson);
export const decodeTriggers = Schema.decodeUnknownOption(TriggersJson);
export const decodePayload = Schema.decodeUnknownOption(StoredPayloadJson);

export type Kind = keyof IosPushRegistration["triggers"];

export interface Device {
  readonly installation_id: string;
  readonly session_id: AuthSessionId;
  readonly token: string;
  readonly topic: string;
  readonly aps_environment: IosPushRegistration["apsEnvironment"];
  readonly triggers_json: string;
  readonly preview: IosPushRegistration["preview"];
  readonly subscribed_at: string;
  readonly registered_at: string;
  readonly updated_at: string;
}

interface Candidate {
  readonly threadId: ThreadId;
  readonly kind: Kind;
  readonly subjectId: string;
  readonly runId?: RunId;
  readonly data: IosPushAlertData;
  readonly confirming: boolean;
  readonly occurredAt: string;
  readonly nextAttemptAt: string;
  readonly expiresAt: string;
  readonly now: string;
}

interface Job {
  readonly id: string;
  readonly thread_id: ThreadId;
  readonly kind: Kind;
  readonly subject_id: string;
  readonly payload_json: string;
  readonly confirming: number;
  readonly attempts: number;
  readonly next_attempt_at: string;
  readonly expires_at: string;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const subscribedBy = (occurredAt: string) => sql`subscribed_at <= ${occurredAt}`;
  const listSubscribedDevices = Effect.fn("IosPushStore.listSubscribedDevices")(function* (
    occurredAt: string,
  ) {
    return yield* sql<Device>`
      SELECT * FROM ios_push_devices
      WHERE ${subscribedBy(occurredAt)}
      ORDER BY subscribed_at, installation_id
    `;
  });

  const readDevice = Effect.fn("IosPushStore.readDevice")(function* (installationId: string) {
    const rows =
      yield* sql<Device>`SELECT * FROM ios_push_devices WHERE installation_id = ${installationId}`;
    return rows[0];
  });

  const readPendingDevice = Effect.fn("IosPushStore.readPendingDevice")(function* (job: Job) {
    const rows = yield* sql<Device>`
      SELECT device.* FROM ios_push_outbox outbox
      JOIN ios_push_devices device ON device.installation_id = outbox.installation_id
      WHERE outbox.id = ${job.id} AND outbox.state = 'pending'
    `;
    return rows[0];
  });

  const register = Effect.fn("IosPushStore.register")(function* (
    installationId: string,
    sessionId: AuthSessionId,
    input: IosPushRegistration,
    now: string,
  ) {
    const triggersJson = yield* encodeTriggers(input.triggers);
    const rows = yield* sql`
      INSERT INTO ios_push_devices (
        installation_id, session_id, token, topic, aps_environment, triggers_json,
        preview, subscribed_at, registered_at, updated_at
      ) VALUES (
        ${installationId}, ${sessionId}, ${input.token.toLowerCase()}, ${input.topic},
        ${input.apsEnvironment}, ${triggersJson}, ${input.preview}, ${now}, ${now}, ${now}
      )
      ON CONFLICT (installation_id) DO UPDATE SET
        token = excluded.token, topic = excluded.topic, aps_environment = excluded.aps_environment,
        triggers_json = excluded.triggers_json, preview = excluded.preview,
        registered_at = CASE
          WHEN ios_push_devices.token = excluded.token
            AND ios_push_devices.topic = excluded.topic
            AND ios_push_devices.aps_environment = excluded.aps_environment
          THEN ios_push_devices.registered_at
          ELSE excluded.registered_at
        END,
        updated_at = excluded.updated_at
      WHERE ios_push_devices.session_id = excluded.session_id
      RETURNING installation_id
    `;
    return rows.length > 0;
  });

  const cancel = (installationId: string, now: string) => sql`
    UPDATE ios_push_outbox SET state = 'cancelled', updated_at = ${now}
    WHERE installation_id = ${installationId} AND state = 'pending'
  `;

  const remove = Effect.fn("IosPushStore.remove")(function* (
    installationId: string,
    sessionId: AuthSessionId,
    now: string,
  ) {
    const device = yield* readDevice(installationId);
    if (device === undefined) return true;
    if (device.session_id !== sessionId) return false;
    yield* sql`DELETE FROM ios_push_devices WHERE installation_id = ${installationId}`;
    yield* cancel(installationId, now);
    return true;
  }, sql.withTransaction);

  const pruneSession = Effect.fn("IosPushStore.pruneSession")(function* (
    sessionId: AuthSessionId,
    now: string,
  ) {
    const devices = yield* sql<{ installation_id: string }>`
      DELETE FROM ios_push_devices WHERE session_id = ${sessionId} RETURNING installation_id
    `;
    for (const device of devices) yield* cancel(device.installation_id, now);
    return devices;
  }, sql.withTransaction);

  const pruneToken = Effect.fn("IosPushStore.pruneToken")(function* (
    job: Job,
    device: Device,
    invalidatedAt: string,
    now: string,
  ) {
    yield* update(job, "failed", job.attempts + 1, now, now);
    const removed = yield* sql`
      DELETE FROM ios_push_devices
      WHERE installation_id = ${device.installation_id} AND session_id = ${device.session_id}
        AND token = ${device.token} AND topic = ${device.topic}
        AND aps_environment = ${device.aps_environment} AND registered_at <= ${invalidatedAt}
      RETURNING installation_id
    `;
    if (removed.length > 0) yield* cancel(device.installation_id, now);
    return removed.length > 0;
  }, sql.withTransaction);

  const enqueue = Effect.fn("IosPushStore.enqueue")(function* (input: Candidate) {
    const payloadJson = yield* encodePayload({ body: input.data });
    const rows = yield* sql`
      INSERT INTO ios_push_outbox (
        id, installation_id, notification_id, thread_id, kind, subject_id, run_id, payload_json,
        state, confirming, attempts, next_attempt_at, expires_at, created_at, updated_at
      )
      SELECT lower(hex(randomblob(16))), installation_id, ${input.data.notificationId},
        ${input.threadId}, ${input.kind}, ${input.subjectId}, ${input.runId ?? null},
        ${payloadJson}, 'pending', ${input.confirming ? 1 : 0}, 0, ${input.nextAttemptAt},
        ${input.expiresAt}, ${input.now}, ${input.now}
      FROM ios_push_devices
      WHERE json_extract(triggers_json, ${`$.${input.kind}`}) = 1
         AND ${subscribedBy(input.occurredAt)}
      ON CONFLICT (installation_id, notification_id) DO NOTHING
      RETURNING id
    `;
    return rows.length > 0;
  });

  const next = sql<Job>`
    SELECT * FROM ios_push_outbox
    WHERE state = 'pending' ORDER BY next_attempt_at LIMIT 1
  `.pipe(Effect.map((rows) => rows[0]));

  const update = Effect.fn("IosPushStore.update")(function* (
    job: Job,
    state: "pending" | "cancelled" | "delivered" | "failed",
    attempts: number,
    nextAttemptAt: string,
    now: string,
    confirming?: boolean,
  ) {
    if (confirming === undefined) {
      yield* sql`
        UPDATE ios_push_outbox SET state = ${state},
          attempts = ${attempts}, next_attempt_at = ${nextAttemptAt}, updated_at = ${now}
        WHERE id = ${job.id} AND state = 'pending'
      `;
      return;
    }
    yield* sql`
      UPDATE ios_push_outbox SET state = ${state}, confirming = ${confirming ? 1 : 0},
        attempts = ${attempts}, next_attempt_at = ${nextAttemptAt}, updated_at = ${now}
      WHERE id = ${job.id} AND state = 'pending'
    `;
  });

  const resetConfirmation = Effect.fn("IosPushStore.resetConfirmation")(function* (
    threadId: ThreadId,
    now: string,
    kind?: "completion",
  ) {
    if (kind === "completion") {
      yield* sql`
        UPDATE ios_push_outbox SET confirming = 0, updated_at = ${now}
        WHERE thread_id = ${threadId}
          AND kind = 'completion'
          AND state = 'pending'
          AND confirming = 1
      `;
      return;
    }
    yield* sql`
      UPDATE ios_push_outbox SET confirming = 0, updated_at = ${now}
      WHERE thread_id = ${threadId}
        AND kind IN ('completion', 'failure')
        AND state = 'pending'
        AND confirming = 1
    `;
  });

  const sweepExpired = Effect.fn("IosPushStore.sweepExpired")(function* (now: string) {
    yield* sql`DELETE FROM ios_push_outbox WHERE expires_at <= ${now}`;
  });

  return {
    readDevice,
    listSubscribedDevices,
    readPendingDevice,
    register,
    remove,
    pruneSession,
    pruneToken,
    enqueue,
    next,
    update,
    resetConfirmation,
    sweepExpired,
  };
});

export type OutboxJob = Job;
