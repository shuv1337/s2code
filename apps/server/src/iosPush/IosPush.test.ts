// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generate temporary P-256 PEM files for APNs configuration tests.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { IosPushAlertData, type IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { resolveReusableDevAuth } from "../auth/ReusableDevAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as IosPush from "./IosPush.ts";
import {
  baseDeps,
  devToken,
  environmentId,
  fixture,
  issuePhone,
  node,
  registration,
  topic,
} from "./IosPush.testkit.ts";
import * as IosPushConfig from "./config.ts";
import * as IosPushHttp from "./http.ts";
import * as Store from "./Store.ts";

const decodeAlertData = Schema.decodeUnknownSync(IosPushAlertData);
const registrationClaim = NodeCrypto.createHash("sha256")
  .update(`ios-push-claim:v1:${registration.token}`)
  .digest("hex");
class PushTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.iosPush) {}

const withRoutes = <A, E, R>(
  use: (
    send: (
      method: "PUT" | "DELETE",
      headers?: Record<string, string>,
      body?: IosPushRegistration,
      installationId?: string,
    ) => Effect.Effect<Response>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const push = yield* IosPush.IosPush;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const routes = HttpApiBuilder.layer(PushTestApi).pipe(
      Layer.provide(IosPushHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(Layer.succeed(IosPush.IosPush, push)),
      Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(node),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      ({ handler }) =>
        use((method, headers = {}, body = registration, installationId = "test-install") =>
          Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1/api/mobile/ios-push/v1/devices/${installationId}`, {
                method,
                headers: { "content-type": "application/json", ...headers },
                ...(method === "PUT" ? { body: JSON.stringify(body) } : {}),
              }),
            ),
          ),
        ),
      ({ dispose }) => Effect.promise(() => dispose()),
    );
  });

it.live(
  "authenticates real phone sessions, rejects restricted principals and protects ownership",
  () =>
    withRoutes((send) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionStore.SessionStore;
        const config = yield* ServerConfig.ServerConfig;
        const { session: owner } = yield* issuePhone();
        const { session: other } = yield* issuePhone();
        const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
        const first = bearer(owner.token);
        const second = bearer(other.token);
        const mcp = yield* sessions.issue({
          method: "bearer-access-token",
          subject: "mcp-client",
          scopes: [AuthOrchestrationReadScope],
        });
        const peer = yield* sessions.issue({
          method: "bearer-access-token",
          subject: "mcp-client",
          scopes: [AuthOrchestrationReadScope],
          peerLink: true,
        });
        const noRead = yield* sessions.issue({
          method: "bearer-access-token",
          scopes: [AuthFilesystemReadScope],
        });
        const devChild = yield* sessions.issue({
          method: "bearer-access-token",
          subject: "reusable-dev-token-child",
          scopes: [AuthOrchestrationReadScope],
        });
        expect((yield* send("PUT")).status).toBe(401);
        expect((yield* send("PUT", bearer("guest-v1.test-signature"))).status).toBe(401);
        expect((yield* send("PUT", bearer(mcp.token))).status).toBe(401);
        expect((yield* send("PUT", bearer(peer.token))).status).toBe(401);
        expect((yield* send("PUT", bearer(noRead.token))).status).toBe(403);
        expect((yield* send("PUT", bearer(devToken))).status).toBe(403);
        expect((yield* send("PUT", bearer(devChild.token))).status).toBe(403);
        const dev = resolveReusableDevAuth(config)!;
        expect((yield* send("PUT", { cookie: `${dev.cookieName}=${devToken}` })).status).toBe(403);
        expect(
          (yield* send("PUT", first, { ...registration, topic: "other.example.mobile" })).status,
        ).toBe(403);
        expect(
          (yield* send("PUT", first, { ...registration, topic: "com.t3tools.mobile" })).status,
        ).toBe(400);
        const badToken = "invalid-token-do-not-echo";
        const invalid = yield* send("PUT", first, { ...registration, token: badToken });
        expect(invalid.status).toBe(400);
        expect(yield* Effect.promise(() => invalid.text())).not.toContain(badToken);
        expect((yield* send("PUT", first, registration, "invalid%20id")).status).toBe(400);
        expect((yield* send("PUT", first)).status).toBe(204);
        expect((yield* send("PUT", second)).status).toBe(403);
        expect((yield* send("DELETE", second)).status).toBe(403);
        const rotated = {
          ...registration,
          token: "b2".repeat(32),
          apsEnvironment: "production",
        } as const;
        expect((yield* send("PUT", first, rotated)).status).toBe(204);
        expect(yield* sql`SELECT session_id, token, aps_environment FROM ios_push_devices`).toEqual(
          [{ session_id: owner.sessionId, token: rotated.token, aps_environment: "production" }],
        );
        expect((yield* send("DELETE", first)).status).toBe(204);
        expect((yield* send("DELETE", first)).status).toBe(204);
        expect(yield* sql`SELECT installation_id FROM ios_push_devices`).toEqual([]);
      }),
    ).pipe(Effect.provide(fixture({ request: () => Effect.die("No APNs in registration test") }))),
);

it.live("requires explicit APNs configuration and fails closed on upstream topics", () =>
  withRoutes((send) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      expect(yield* IosPushConfig.load({})).toBeNull();
      const keyPath = yield* fs.makeTempFileScoped();
      const key = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
      yield* fs.writeFileString(keyPath, key.export({ format: "pem", type: "pkcs8" }).toString());
      const env = {
        S2CODE_IOS_APNS_KEY_PATH: keyPath,
        S2CODE_IOS_APNS_KEY_ID: "TESTKEY123",
        S2CODE_IOS_APNS_TEAM_ID: "TESTTEAM12",
        S2CODE_IOS_APNS_TOPICS: topic,
      };
      expect((yield* IosPushConfig.load(env))?.topics).toEqual(new Set([topic]));
      expect(
        yield* IosPushConfig.load({
          ...env,
          S2CODE_IOS_APNS_TOPICS: `${topic},COM.T3TOOLS.mobile`,
        }),
      ).toBeNull();
      const { session } = yield* issuePhone();
      const headers = { authorization: `Bearer ${session.token}` };
      expect((yield* send("PUT", headers)).status).toBe(503);
      expect((yield* send("DELETE", headers)).status).toBe(503);
      const store = yield* Store.make;
      const occurredAt = yield* DateTime.now;
      yield* store.register(
        "existing-phone",
        session.sessionId,
        registration,
        DateTime.formatIso(occurredAt),
      );
      const push = yield* IosPush.IosPush;
      expect(yield* push.claimFor({ kind: "input", occurredAt })).toEqual([]);
    }),
  ).pipe(
    Effect.scoped,
    Effect.provide(fixture({ request: () => Effect.die("APNs is disabled") }, { enabled: false })),
  ),
);

const provider = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: provider, model: "fixture-model" };

const threadCreated = (
  threadId: ThreadId,
  now: DateTime.Utc,
): Extract<OrchestrationV2DomainEvent, { type: "thread.created" }> => ({
  id: EventId.make(`${threadId}-created`),
  type: "thread.created",
  threadId,
  occurredAt: now,
  payload: {
    id: threadId,
    projectId: ProjectId.make("fixture-project"),
    title: "Private thread title",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: provider,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  },
});

const runEvent = (
  threadId: ThreadId,
  ordinal: number,
  status: "running" | "completed" | "failed",
  now: DateTime.Utc,
  suffix = status,
): OrchestrationV2DomainEvent => {
  const runId = RunId.make(`${threadId}-run-${ordinal}`);
  const payload: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal,
    status,
    providerInstanceId: provider,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`${runId}-user`),
    rootNodeId: null,
    activeAttemptId: null,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    checkpointId: null,
    contextHandoffId: null,
  };
  return {
    id: EventId.make(`${runId}-${suffix}`),
    type: status === "running" ? "run.created" : "run.updated",
    threadId,
    runId,
    occurredAt: now,
    payload,
  };
};

const requestEvent = (
  threadId: ThreadId,
  name: string,
  kind: "command" | "user_input",
  now: DateTime.Utc,
  status: "pending" | "resolved" = "pending",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${name}-${status}`),
  type: "runtime-request.updated",
  threadId,
  occurredAt: now,
  payload: {
    id: RuntimeRequestId.make(name),
    nodeId: NodeId.make(`${name}-node`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind,
    status,
    // Message requests can wait without having a live provider session.
    responseCapability: { type: "message" },
    createdAt: now,
    resolvedAt: status === "resolved" ? now : null,
  },
});

const backgroundEvent = (
  threadId: ThreadId,
  now: DateTime.Utc,
  status: "running" | "completed",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${threadId}-background-${status}`),
  type: "turn-item.updated",
  threadId,
  occurredAt: now,
  payload: {
    id: TurnItemId.make(`${threadId}-background-tool`),
    threadId,
    type: "dynamic_tool",
    toolName: "watch",
    runId: RunId.make(`${threadId}-run-1`),
    nodeId: NodeId.make("background-node"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
    updatedAt: now,
    status,
    input: { command: "secret-command", diff: "secret-diff" },
  },
});

it.effect(
  "uses the owning environment and holds a parent completion for an actionable child wait",
  () =>
    Effect.gen(function* () {
      const received = yield* Queue.unbounded<string>();
      const transport = {
        request: ({ body }: Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0]) =>
          Queue.offer(received, body).pipe(Effect.as({ status: 200, body: "" })),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "install", registration);
        yield* push.start();
        yield* TestClock.adjust("1 second");

        const at = yield* DateTime.now;
        const parent = ThreadId.make("local-delegated-run");
        const child = ThreadId.make("local-child");
        const parentCreated = threadCreated(parent, at);
        const childCreated = threadCreated(child, at);
        const task = NodeId.make("child-task");
        yield* sink.write({
          events: [
            {
              ...parentCreated,
              payload: {
                ...parentCreated.payload,
                delegatedFrom: {
                  environmentId: EnvironmentId.make("remote-delegator"),
                  threadId: ThreadId.make("remote-thread"),
                  title: "Remote delegator",
                },
              },
            },
            {
              ...childCreated,
              payload: {
                ...childCreated.payload,
                lineage: {
                  rootThreadId: parent,
                  parentThreadId: parent,
                  relationshipToParent: "subagent",
                },
              },
            },
            runEvent(parent, 1, "running", at),
            runEvent(child, 1, "running", at),
            {
              id: EventId.make("child-task-started"),
              type: "subagent.updated",
              threadId: parent,
              occurredAt: at,
              payload: {
                id: task,
                threadId: parent,
                runId: RunId.make(`${parent}-run-1`),
                parentNodeId: task,
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: provider,
                providerThreadId: null,
                childThreadId: child,
                nativeTaskRef: null,
                prompt: "private delegation prompt",
                title: null,
                model: null,
                status: "running",
                result: null,
                startedAt: at,
                completedAt: null,
                updatedAt: at,
              },
            },
            requestEvent(child, "child-approval", "command", at),
          ],
        });
        yield* TestClock.adjust("0 millis");
        expect(yield* Queue.size(received), "the child approval reaches the parent").toBe(1);
        const approval = yield* Queue.take(received);
        expect(approval).not.toContain("private delegation prompt");
        expect(JSON.parse(approval)).toMatchObject({
          aps: { alert: { body: "An agent needs your approval." } },
          body: { environmentId, threadId: parent },
        });
        expect(JSON.parse(approval).body).not.toHaveProperty("runId");
        yield* sink.write({ events: [runEvent(parent, 1, "completed", at)] });
        yield* TestClock.adjust("0 millis");
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(received)).toBe(0);
        yield* sink.write({
          events: [requestEvent(child, "child-approval", "command", at, "resolved")],
        });
        yield* TestClock.adjust("0 millis");
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(received)).toBe(0);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(received), "completion after the child wait clears").toBe(1);
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent finished its run." } },
          body: { environmentId, threadId: parent, runId: `${parent}-run-1` },
        });
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect(
  "observes committed waits and final runs, suppresses startup/continuation and projects safe previews",
  () =>
    Effect.gen(function* () {
      const received = yield* Queue.unbounded<string>();
      const transport = {
        request: ({ body }: Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0]) =>
          Queue.offer(received, body).pipe(Effect.as({ status: 200, body: "" })),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "generic", registration);
        yield* push.register(principal, "title", { ...registration, preview: "title" });
        const old = ThreadId.make("startup-existing");
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [threadCreated(old, now), runEvent(old, 1, "completed", now)],
        });
        yield* push.start();
        yield* TestClock.adjust("1 second");
        expect(yield* sql`SELECT * FROM ios_push_outbox`).toEqual([]);

        const thread = ThreadId.make("thread-live");
        const at = yield* DateTime.now;
        const approval = requestEvent(thread, "approval", "command", at);
        yield* sink.write({
          events: [threadCreated(thread, at), runEvent(thread, 1, "running", at), approval],
        });
        const readPair = Effect.gen(function* () {
          const first = yield* Queue.take(received);
          const second = yield* Queue.take(received);
          expect(first + second).not.toMatch(
            /secret-command|secret-diff|raw run error|question text/,
          );
          const pair = [first, second].map((body) => JSON.parse(body));
          expect(pair.map((payload) => payload.aps.alert.title).sort()).toEqual([
            "Private thread title",
            "S2Code",
          ]);
          for (const payload of pair) {
            expect(payload.aps.badge).toBe(1);
            expect(decodeAlertData(payload.body)).toMatchObject({
              v: 1,
              environmentId,
              threadId: thread,
            });
          }
          expect(pair[0].body.notificationId).toBe(pair[1].body.notificationId);
          return pair[0].aps.alert.body;
        });
        expect(yield* readPair).toBe("An agent needs your approval.");
        yield* sink.write({
          events: [{ ...approval, id: EventId.make("approval-repeated-commit") }],
        });
        yield* sink.write({
          events: [
            requestEvent(thread, "approval", "command", at, "resolved"),
            requestEvent(thread, "input", "user_input", at),
          ],
        });
        expect(yield* readPair).toBe("An agent is waiting for your input.");
        yield* sink.write({
          events: [
            requestEvent(thread, "input", "user_input", at, "resolved"),
            backgroundEvent(thread, at, "running"),
            runEvent(thread, 1, "completed", at),
          ],
        });
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(received)).toBe(0);
        expect(yield* sql`SELECT attempts FROM ios_push_outbox WHERE kind = 'completion'`).toEqual([
          { attempts: 0 },
          { attempts: 0 },
        ]);

        const continuedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            backgroundEvent(thread, continuedAt, "completed"),
            runEvent(thread, 2, "running", continuedAt),
          ],
        });
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(received)).toBe(0);
        expect(yield* sql`SELECT state FROM ios_push_outbox WHERE kind = 'completion'`).toEqual([
          { state: "cancelled" },
          { state: "cancelled" },
        ]);
        const failedAt = yield* DateTime.now;
        yield* sink.write({ events: [runEvent(thread, 2, "failed", failedAt)] });
        yield* TestClock.adjust("5 seconds");
        expect(yield* readPair).toBe("An agent run failed.");
        const doneAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            runEvent(thread, 3, "running", doneAt),
            runEvent(thread, 3, "completed", doneAt),
          ],
        });
        yield* TestClock.adjust("5 seconds");
        expect(yield* readPair).toBe("An agent finished its run.");
        expect(yield* sql`SELECT COUNT(*) AS count FROM ios_push_outbox`).toEqual([{ count: 10 }]);
        const duplicateError = yield* Effect.flip(sql`
          INSERT INTO ios_push_outbox (
            id, installation_id, notification_id, thread_id, kind, subject_id, run_id,
            payload_json, state, confirming, attempts, next_attempt_at, expires_at,
            created_at, updated_at
          )
          SELECT
            'duplicate', installation_id, notification_id, thread_id, kind, subject_id, run_id,
            payload_json, state, confirming, attempts, next_attempt_at, expires_at,
            created_at, updated_at
          FROM ios_push_outbox LIMIT 1
        `);
        expect(duplicateError.reason._tag).toBe("UniqueViolation");
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect(
  "retries within the expiry, drops stale waits, and prunes only the invalid registration",
  () =>
    Effect.gen(function* () {
      type Request = Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0];
      type Response = { status: number; body: string };
      const received = yield* Queue.unbounded<{
        request: Request;
        reply: Deferred.Deferred<Response>;
      }>();
      const transport = {
        request: (request: Request) =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<Response>();
            yield* Queue.offer(received, { request, reply });
            return yield* Deferred.await(reply);
          }),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "install", registration);
        yield* push.start();
        yield* TestClock.adjust("1 second");
        const thread = ThreadId.make("retry-thread");
        const at = yield* DateTime.now;
        yield* sink.write({ events: [threadCreated(thread, at)] });
        const ask = Effect.fnUntraced(function* (name: string) {
          const askedAt = yield* DateTime.now;
          yield* sink.write({ events: [requestEvent(thread, name, "user_input", askedAt)] });
          return yield* Queue.take(received);
        });
        const answer = Effect.fnUntraced(function* (name: string) {
          yield* sink.write({
            events: [requestEvent(thread, name, "user_input", yield* DateTime.now, "resolved")],
          });
        });
        const respond = Effect.fnUntraced(function* (
          message: { reply: Deferred.Deferred<Response> },
          status: number,
          body = "",
        ) {
          yield* Deferred.succeed(message.reply, { status, body });
          yield* TestClock.adjust("0 millis");
        });
        const unavailable = (timestamp: number) =>
          JSON.stringify({ reason: "Unregistered", timestamp });
        const getJob = (subject: string) => sql<{ state: string; attempts: number }>`
        SELECT state, attempts FROM ios_push_outbox WHERE subject_id = ${subject}
      `;
        const devices = sql<{ token: string }>`SELECT token FROM ios_push_devices`;

        const first = yield* ask("retry");
        expect(first.request.headers["apns-expiration"]).toBe("901");
        yield* respond(first, 429);
        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(received)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* respond(yield* Queue.take(received), 503);
        yield* TestClock.adjust("2 seconds");
        yield* respond(yield* Queue.take(received), 200);
        expect(yield* getJob("retry")).toEqual([{ state: "delivered", attempts: 3 }]);
        yield* answer("retry");

        yield* respond(yield* ask("stale-wait"), 429);
        yield* answer("stale-wait");
        yield* TestClock.adjust("1 second");
        expect(yield* getJob("stale-wait")).toEqual([{ state: "cancelled", attempts: 1 }]);
        expect(yield* Queue.size(received)).toBe(0);

        const rotated = { ...registration, token: "b2".repeat(32) };
        const oldAttempt = yield* ask("rotated-token");
        yield* TestClock.adjust("1 second");
        yield* push.register(principal, "install", rotated);
        const refreshTime = (yield* DateTime.now).epochMilliseconds;
        yield* respond(oldAttempt, 410, unavailable(refreshTime));
        expect(yield* devices).toEqual([{ token: rotated.token }]);
        yield* answer("rotated-token");

        yield* respond(yield* ask("stale-timestamp"), 410, unavailable(refreshTime - 1));
        expect(yield* devices).toEqual([{ token: rotated.token }]);
        yield* answer("stale-timestamp");

        yield* respond(yield* ask("no-apple-timestamp"), 400, '{"reason":"BadDeviceToken"}');
        expect(yield* devices).toEqual([{ token: rotated.token }]);
        yield* answer("no-apple-timestamp");

        const shortLived = yield* ask("expiring");
        // The 1 s retry lands in the alert's last fractional second, which APNs already treats as expired.
        const expiresAt = DateTime.formatIso(
          DateTime.add(yield* DateTime.now, { milliseconds: 1_500 }),
        );
        yield* sql`UPDATE ios_push_outbox SET expires_at = ${expiresAt} WHERE subject_id = 'expiring'`;
        yield* respond(shortLived, 429);
        yield* TestClock.adjust("1 second");
        expect(yield* getJob("expiring")).toEqual([{ state: "cancelled", attempts: 1 }]);
        expect(yield* Queue.size(received)).toBe(0);
        yield* answer("expiring");

        yield* respond(yield* ask("unregistered"), 410, unavailable(refreshTime));
        expect(yield* devices).toEqual([]);
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect("matches outbox subscription timing but does not apply per-kind triggers to claims", () =>
  Effect.gen(function* () {
    const push = yield* IosPush.IosPush;
    const store = yield* Store.make;
    const sql = yield* SqlClient.SqlClient;
    const { principal } = yield* issuePhone();
    yield* push.start();
    const before = yield* DateTime.now;
    yield* TestClock.adjust("1 second");
    yield* push.register(principal, "phone", {
      ...registration,
      token: registration.token.toUpperCase(),
    });
    const after = yield* DateTime.now;
    const threadId = ThreadId.make("claim-enqueue");
    for (const { occurredAt, expected } of [
      { occurredAt: before, expected: false },
      { occurredAt: after, expected: true },
    ]) {
      const timestamp = DateTime.formatIso(occurredAt);
      const notificationId = (expected ? "2" : "1").repeat(64);
      expect(
        yield* store.enqueue({
          threadId,
          kind: "approval",
          subjectId: notificationId,
          data: { v: 1, environmentId, threadId, notificationId },
          confirming: true,
          occurredAt: timestamp,
          nextAttemptAt: timestamp,
          expiresAt: DateTime.formatIso(DateTime.add(after, { minutes: 1 })),
          now: DateTime.formatIso(after),
        }),
      ).toBe(expected);
      expect(yield* push.claimFor({ kind: "approval", occurredAt })).toEqual(
        expected ? [registrationClaim] : [],
      );
    }
    yield* push.register(principal, "phone", {
      ...registration,
      triggers: { approval: false, input: false, completion: false, failure: false },
    });
    const event = { kind: "approval", occurredAt: after } as const;
    expect(yield* push.claimFor(event)).toEqual([registrationClaim]);
    expect(yield* push.claimFor(null)).toEqual([]);
    yield* sql`UPDATE ios_push_devices SET topic = 'dev.s2code.unconfigured'`;
    expect(yield* push.claimFor(event)).toEqual([]);
  }).pipe(Effect.provide(fixture({ request: () => Effect.die("Unexpected APNs call") }))),
);

it.effect.each([
  { reason: "BadDeviceToken", recoverByRegistering: true },
  { reason: "DeviceTokenNotForTopic", recoverByRegistering: false },
  { reason: "BadCollapseId", recoverByRegistering: true },
])(
  "excludes only the rejected $reason registration and keeps rotations eligible",
  ({ reason, recoverByRegistering }) =>
    Effect.gen(function* () {
      const replies = yield* Queue.unbounded<Deferred.Deferred<{ status: number; body: string }>>();
      const transport = {
        request: () =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<{ status: number; body: string }>();
            yield* Queue.offer(replies, reply);
            return yield* Deferred.await(reply);
          }),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const { principal } = yield* issuePhone();
        const secondClaim = "79423c9e74708ce212f85072f77a8240e170d63fb527df976abdfef114c81568";
        const rotatedClaim = "10ce9a87bc5995a1bdd35037de6c50d653d4858ec9f122e72c80ba5388fe24ba";
        yield* push.register(principal, "first", registration);
        yield* push.register(principal, "second", {
          ...registration,
          token: "b2".repeat(32),
          triggers: { ...registration.triggers, input: false },
        });
        yield* push.start();
        const occurredAt = yield* DateTime.now;
        const event = { kind: "input", occurredAt } as const;
        const thread = ThreadId.make("device-rejection");
        yield* sink.write({ events: [threadCreated(thread, occurredAt)] });
        const sendInput = Effect.fnUntraced(function* (id: string) {
          yield* sink.write({
            events: [requestEvent(thread, id, "user_input", yield* DateTime.now)],
          });
          return yield* Queue.take(replies);
        });
        const resolveInput = (id: string) =>
          DateTime.now.pipe(
            Effect.flatMap((at) =>
              sink.write({ events: [requestEvent(thread, id, "user_input", at, "resolved")] }),
            ),
          );
        const reject = (reply: Deferred.Deferred<{ status: number; body: string }>) =>
          Deferred.succeed(reply, { status: 400, body: JSON.stringify({ reason }) }).pipe(
            Effect.andThen(TestClock.adjust("0 millis")),
          );
        expect(yield* push.claimFor(event)).toEqual([registrationClaim, secondClaim]);
        yield* reject(yield* sendInput("rejected"));
        expect(yield* push.claimFor(event)).toEqual([secondClaim]);
        yield* resolveInput("rejected");
        if (recoverByRegistering) {
          yield* push.register(principal, "first", registration);
        } else {
          yield* Deferred.succeed(yield* sendInput("accepted"), { status: 200, body: "" });
          yield* TestClock.adjust("0 millis");
          yield* resolveInput("accepted");
        }
        expect(yield* push.claimFor(event)).toEqual([registrationClaim, secondClaim]);

        const oldReply = yield* sendInput("rotate-before-reply");
        yield* TestClock.adjust("1 millis");
        yield* push.register(principal, "first", { ...registration, token: "c3".repeat(32) });
        yield* reject(oldReply);
        expect(yield* push.claimFor(event)).toEqual([rotatedClaim, secondClaim]);
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect.each([
  { status: 403, reason: "InvalidProviderToken" },
  { status: 403, reason: "BadEnvironmentKeyIdInToken" },
  { status: 403, reason: "NotYetDocumented" },
  { status: 400, reason: "BadTopic" },
  { status: 403, reason: "TopicDisallowed" },
])(
  "withholds a healthy peer's claim after one $reason until APNs accepts a send",
  ({ status, reason }) => {
    const responses = [
      { status, body: JSON.stringify({ reason }) },
      { status: 503, body: "" },
      { status: 200, body: "" },
    ];
    const transport = {
      request: () =>
        Effect.sync(() => {
          const response = responses.shift();
          if (!response) throw new Error("Unexpected APNs request");
          return response;
        }),
    };
    return Effect.gen(function* () {
      const push = yield* IosPush.IosPush;
      const apns = yield* ApnsClient.ApnsClient;
      const { principal } = yield* issuePhone();
      yield* push.register(principal, "first", registration);
      yield* push.register(principal, "second", { ...registration, token: "b2".repeat(32) });
      yield* push.start();
      const occurredAt = yield* DateTime.now;
      const event = { kind: "input", occurredAt } as const;
      const delivery = {
        ...registration,
        notificationId: "1".repeat(64),
        expiresAt: occurredAt.epochMilliseconds + 60_000,
        payload: "{}",
      };
      const claims = [
        registrationClaim,
        "79423c9e74708ce212f85072f77a8240e170d63fb527df976abdfef114c81568",
      ];
      expect(yield* push.claimFor(event)).toEqual(claims);
      yield* apns.send(delivery);
      expect(yield* push.claimFor(event)).toEqual([]);
      yield* apns.send(delivery);
      expect(yield* push.claimFor(event)).toEqual([]);
      yield* apns.send(delivery);
      expect(yield* push.claimFor(event)).toEqual(claims);
    }).pipe(Effect.provide(fixture(transport)));
  },
);

it.effect(
  "retries idle timeouts and device throttling without blaming the phone or its route",
  () =>
    Effect.gen(function* () {
      type Response = { status: number; body: string };
      const replies = yield* Queue.unbounded<Deferred.Deferred<Response>>();
      const transport = {
        request: () =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<Response>();
            yield* Queue.offer(replies, reply);
            return yield* Deferred.await(reply);
          }),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "first", registration);
        yield* push.register(principal, "second", {
          ...registration,
          token: "b2".repeat(32),
          triggers: { ...registration.triggers, input: false },
        });
        yield* push.start();
        const occurredAt = yield* DateTime.now;
        const event = { kind: "input", occurredAt } as const;
        const claims = [
          registrationClaim,
          "79423c9e74708ce212f85072f77a8240e170d63fb527df976abdfef114c81568",
        ];
        const thread = ThreadId.make("transient-rejections");
        yield* sink.write({
          events: [
            threadCreated(thread, occurredAt),
            requestEvent(thread, "throttled", "user_input", occurredAt),
          ],
        });
        const answerRetry = Effect.fnUntraced(function* (
          backoffSeconds: number,
          status: number,
          reason: string,
        ) {
          yield* TestClock.adjust(Duration.seconds(backoffSeconds));
          const body = JSON.stringify({ reason });
          yield* Deferred.succeed(yield* Queue.take(replies), { status, body });
          yield* TestClock.adjust("0 millis");
        });

        yield* answerRetry(0, 400, "IdleTimeout");
        expect(yield* push.claimFor(event)).toEqual(claims);
        yield* answerRetry(1, 429, "TooManyRequests");
        yield* answerRetry(2, 429, "TooManyRequests");
        yield* answerRetry(4, 429, "TooManyRequests");
        expect(yield* push.claimFor(event)).toEqual(claims);
        yield* answerRetry(8, 400, "NotYetDocumented");
        expect(yield* push.claimFor(event)).toEqual(claims);
        yield* answerRetry(16, 429, "TooManyProviderTokenUpdates");
        expect(yield* push.claimFor(event)).toEqual([]);
        yield* TestClock.adjust("32 seconds");
        yield* Deferred.succeed(yield* Queue.take(replies), { status: 200, body: "" });
        yield* TestClock.adjust("0 millis");
        expect(yield* push.claimFor(event)).toEqual(claims);
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect.each([
  {
    label: "a different topic",
    otherTopic: "dev.s2code.other",
    otherEnvironment: "sandbox",
    reason: "BadTopic",
  },
  {
    label: "a different APNs environment",
    otherTopic: topic,
    otherEnvironment: "production",
    reason: "BadCertificateEnvironment",
  },
] as const)(
  "does not restore a rejected route when $label accepts a send",
  ({ otherTopic, otherEnvironment, reason }) => {
    const replies = [
      { status: reason === "BadTopic" ? 400 : 403, body: JSON.stringify({ reason }) },
      { status: 200, body: "" },
    ];
    const transport = {
      request: () =>
        Effect.sync(() => {
          const next = replies.shift();
          if (!next) throw new Error("Unexpected APNs request");
          return next;
        }),
    };
    return Effect.gen(function* () {
      const push = yield* IosPush.IosPush;
      const apns = yield* ApnsClient.ApnsClient;
      const { principal } = yield* issuePhone();
      const other = {
        ...registration,
        token: "b2".repeat(32),
        topic: otherTopic,
        apsEnvironment: otherEnvironment,
      };
      yield* push.register(principal, "first", registration);
      yield* push.register(principal, "other", other);
      yield* push.start();
      const occurredAt = yield* DateTime.now;
      const event = { kind: "input", occurredAt } as const;
      const job = {
        notificationId: "1".repeat(64),
        expiresAt: occurredAt.epochMilliseconds + 60_000,
        payload: "{}",
      };
      const otherClaim = "79423c9e74708ce212f85072f77a8240e170d63fb527df976abdfef114c81568";
      expect(yield* push.claimFor(event)).toEqual([registrationClaim, otherClaim]);
      yield* apns.send({ ...registration, ...job });
      expect(yield* push.claimFor(event)).toEqual([otherClaim]);
      yield* apns.send({ ...other, ...job });
      expect(yield* push.claimFor(event)).toEqual([otherClaim]);
    }).pipe(Effect.provide(fixture(transport, { topics: new Set([topic, otherTopic]) })));
  },
);

it.effect(
  "withdraws a route's claims for unexplained failures but not for rejected devices",
  () => {
    const replies = [
      { status: 400, body: '{"reason":"BadDeviceToken"}' },
      { status: 410, body: '{"reason":"Unregistered"}' },
      { status: 400, body: '{"reason":"DeviceTokenNotForTopic"}' },
      { status: 429, body: '{"reason":"TooManyRequests"}' },
      { status: 400, body: '{"reason":"BadExpirationDate"}' },
      { status: 405, body: "" },
      { status: 408, body: "<html>Request Timeout</html>" },
      { status: 200, body: "" },
      { status: 403, body: "<html>Forbidden</html>" },
    ];
    const transport = {
      request: () =>
        Effect.sync(() => {
          const next = replies.shift();
          if (!next) throw new Error("Unexpected APNs request");
          return next;
        }),
    };
    return Effect.gen(function* () {
      const push = yield* IosPush.IosPush;
      const apns = yield* ApnsClient.ApnsClient;
      const { principal } = yield* issuePhone();
      yield* push.register(principal, "healthy", registration);
      yield* push.start();
      const occurredAt = yield* DateTime.now;
      const event = { kind: "input", occurredAt } as const;
      const delivery = {
        ...registration,
        notificationId: "1".repeat(64),
        expiresAt: occurredAt.epochMilliseconds + 60_000,
        payload: "{}",
      };
      for (const token of ["b2", "c3", "d4", "e5"]) {
        yield* apns.send({ ...delivery, token: token.repeat(32) });
      }
      expect(yield* push.claimFor(event)).toEqual([registrationClaim]);
      yield* apns.send(delivery);
      yield* apns.send(delivery);
      expect(yield* push.claimFor(event)).toEqual([registrationClaim]);
      yield* apns.send(delivery);
      expect(yield* push.claimFor(event)).toEqual([]);
      yield* apns.send(delivery);
      expect(yield* push.claimFor(event)).toEqual([registrationClaim]);
      yield* apns.send(delivery);
      expect(yield* push.claimFor(event)).toEqual([]);
    }).pipe(Effect.provide(fixture(transport)));
  },
);

it.effect("stops claiming in the whole second where the sender discards the alert", () =>
  Effect.gen(function* () {
    const push = yield* IosPush.IosPush;
    const apns = yield* ApnsClient.ApnsClient;
    const { principal } = yield* issuePhone();
    yield* push.register(principal, "phone", registration);
    yield* push.start();
    yield* TestClock.adjust("500 millis");
    const occurredAt = yield* DateTime.now;
    const event = { kind: "input", occurredAt } as const;
    const waitTtl = Duration.minutes(15);
    const delivery = {
      ...registration,
      notificationId: "1".repeat(64),
      expiresAt: occurredAt.epochMilliseconds + Duration.toMillis(waitTtl),
      payload: "{}",
    };
    yield* TestClock.adjust(Duration.subtract(waitTtl, Duration.millis(501)));
    expect(yield* push.claimFor(event)).toEqual([registrationClaim]);
    // 500 ms before the millisecond expiry, in the second APNs would already treat as expired.
    yield* TestClock.adjust("1 millis");
    expect(yield* apns.send(delivery)).toEqual({ kind: "discarded" });
    expect(yield* push.claimFor(event)).toEqual([]);
  }).pipe(Effect.provide(fixture({ request: () => Effect.die("Unexpected APNs call") }))),
);

it.effect("forgets a rejection that arrives after its registration was removed", () =>
  Effect.gen(function* () {
    type Response = { status: number; body: string };
    const replies = yield* Queue.unbounded<Deferred.Deferred<Response>>();
    const transport = {
      request: () =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<Response>();
          yield* Queue.offer(replies, reply);
          return yield* Deferred.await(reply);
        }),
    };
    yield* Effect.gen(function* () {
      const push = yield* IosPush.IosPush;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* Store.make;
      const { principal, session } = yield* issuePhone();
      yield* push.register(principal, "phone", registration);
      yield* push.start();
      const occurredAt = yield* DateTime.now;
      const thread = ThreadId.make("rejection-after-removal");
      yield* sink.write({
        events: [
          threadCreated(thread, occurredAt),
          requestEvent(thread, "in-flight", "user_input", occurredAt),
        ],
      });
      const inFlight = yield* Queue.take(replies);
      const removed = yield* store.readDevice("phone");
      yield* push.remove(principal, "phone");
      yield* Deferred.succeed(inFlight, {
        status: 400,
        body: '{"reason":"DeviceTokenNotForTopic"}',
      });
      yield* TestClock.adjust("0 millis");
      // Only an identical row can reveal a remembered rejection, and the service never writes one
      // without clearing it, so restore the row through the store.
      yield* store.register("phone", session.sessionId, registration, removed!.updated_at);
      expect(yield* push.claimFor({ kind: "input", occurredAt })).toEqual([registrationClaim]);
    }).pipe(Effect.provide(fixture(transport)));
  }),
);

it.effect("cancels pending work and stops claiming for revoked and expired sessions", () =>
  Effect.gen(function* () {
    const attempted = yield* Queue.unbounded<string>();
    const transport = {
      request: ({ body }: Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0]) =>
        Queue.offer(attempted, body).pipe(Effect.as({ status: 200, body: "" })),
    };
    yield* Effect.gen(function* () {
      const push = yield* IosPush.IosPush;
      const sink = yield* EventSink.EventSinkV2;
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const expired = yield* issuePhone(Duration.seconds(2));
      const revoked = yield* issuePhone();
      yield* push.register(expired.principal, "expires", registration);
      const revokedRegistration = { ...registration, token: "b2".repeat(32) };
      yield* push.register(revoked.principal, "revokes-first", revokedRegistration);
      yield* push.register(revoked.principal, "revokes-second", revokedRegistration);
      yield* push.start();
      yield* TestClock.adjust("1 second");
      const thread = ThreadId.make("terminal-on-revocation");
      const at = yield* DateTime.now;
      yield* sink.write({
        events: [
          threadCreated(thread, at),
          runEvent(thread, 1, "running", at),
          runEvent(thread, 1, "completed", at),
        ],
      });
      yield* TestClock.adjust("0 millis");
      expect(
        yield* sql`SELECT COUNT(*) AS count FROM ios_push_outbox WHERE state = 'pending'`,
      ).toEqual([{ count: 3 }]);
      const event = { kind: "completion", occurredAt: at } as const;
      expect(yield* push.claimFor(event)).toHaveLength(2);
      yield* sessions.revoke(revoked.session.sessionId);
      expect(yield* push.claimFor(event)).toEqual([registrationClaim]);
      yield* TestClock.adjust("1 second");
      expect(yield* push.claimFor(event)).toEqual([]);
      yield* TestClock.adjust("4 seconds");
      expect(yield* Queue.size(attempted)).toBe(0);
      expect(yield* sql`SELECT installation_id FROM ios_push_devices`).toEqual([]);
      expect(
        yield* sql`SELECT COUNT(*) AS count FROM ios_push_outbox WHERE state = 'cancelled'`,
      ).toEqual([{ count: 3 }]);
    }).pipe(Effect.provide(fixture(transport)));
  }),
);

it.effect(
  "reclaims an installation whose previous owner session expired and cancels its pending jobs",
  () =>
    Effect.gen(function* () {
      const attempted = yield* Queue.unbounded<string>();
      const transport = {
        request: ({ body }: Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0]) =>
          Queue.offer(attempted, body).pipe(Effect.as({ status: 200, body: "" })),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const original = yield* issuePhone(Duration.seconds(2));
        const relogin = yield* issuePhone(Duration.days(1));
        yield* push.register(original.principal, "reclaim-phone", registration);
        yield* push.start();
        yield* TestClock.adjust("1 second");
        const thread = ThreadId.make("reclaim-thread");
        const at = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(thread, at),
            runEvent(thread, 1, "running", at),
            runEvent(thread, 1, "completed", at),
          ],
        });
        yield* TestClock.adjust("0 millis");
        // While the original session is still active, another session cannot take over.
        expect(
          yield* Effect.flip(push.register(relogin.principal, "reclaim-phone", registration)),
        ).toMatchObject({ reason: "installation" });

        // After the original session expires (at t=2s, before the 5s completion hold fires),
        // the re-logged-in session cleanly reclaims the installation and cancels old pending jobs.
        yield* TestClock.adjust("2 seconds");
        const refreshed = { ...registration, token: "c3".repeat(32) };
        yield* push.register(relogin.principal, "reclaim-phone", refreshed);
        expect(yield* sql`SELECT session_id, token FROM ios_push_devices`).toEqual([
          { session_id: relogin.session.sessionId, token: refreshed.token },
        ]);
        expect(
          yield* sql`SELECT state FROM ios_push_outbox WHERE installation_id = 'reclaim-phone'`,
        ).toEqual([{ state: "cancelled" }]);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(attempted)).toBe(0);
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect("does not drop a committed notification when an identical PUT refreshes the device", () =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<string>();
    const transport = {
      request: ({ body }: Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0]) =>
        Queue.offer(received, body).pipe(Effect.as({ status: 200, body: "" })),
    };
    yield* Effect.gen(function* () {
      const push = yield* IosPush.IosPush;
      const sink = yield* EventSink.EventSinkV2;
      const { principal } = yield* issuePhone();
      yield* push.register(principal, "refresh-phone", registration);
      yield* push.start();
      yield* TestClock.adjust("1 second");
      const thread = ThreadId.make("refresh-thread");
      const createdAt = yield* DateTime.now;
      yield* sink.write({ events: [threadCreated(thread, createdAt)] });
      const occurredAt = yield* DateTime.now;
      yield* TestClock.adjust("2 seconds");
      // Identical foreground refresh occurs AFTER the event timestamp, before observation.
      yield* push.register(principal, "refresh-phone", registration);
      yield* sink.write({
        events: [requestEvent(thread, "refresh-wait", "user_input", occurredAt)],
      });
      const body = yield* Queue.take(received);
      expect(JSON.parse(body).aps.alert.body).toBe("An agent is waiting for your input.");
    }).pipe(Effect.provide(fixture(transport)));
  }),
);

it.effect(
  "starts the confirmation hold only after background work clears and cancels if settled during the hold",
  () =>
    Effect.gen(function* () {
      const received = yield* Queue.unbounded<string>();
      const transport = {
        request: ({ body }: Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0]) =>
          Queue.offer(received, body).pipe(Effect.as({ status: 200, body: "" })),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "hold-phone", registration);
        yield* push.start();
        yield* TestClock.adjust("1 second");

        // Case A: monitor finishes just before retry, continuation starts 1s later -> no premature alert.
        const continued = ThreadId.make("hold-then-continue");
        const t0 = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(continued, t0),
            runEvent(continued, 1, "running", t0),
            backgroundEvent(continued, t0, "running"),
            runEvent(continued, 1, "completed", t0),
          ],
        });
        yield* TestClock.adjust("4 seconds");
        yield* sink.write({
          events: [backgroundEvent(continued, yield* DateTime.now, "completed")],
        });
        // Retry at t=5s sees hold cleared -> enters 5s confirmation instead of sending immediately.
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.size(received)).toBe(0);
        expect(
          yield* sql`SELECT state, confirming FROM ios_push_outbox WHERE thread_id = ${continued}`,
        ).toEqual([{ state: "pending", confirming: 1 }]);
        // Continuation starts 1s later (within the confirmation window) -> cancels alert.
        yield* TestClock.adjust("1 second");
        yield* sink.write({ events: [runEvent(continued, 2, "running", yield* DateTime.now)] });
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(received)).toBe(0);
        expect(
          yield* sql`SELECT state FROM ios_push_outbox WHERE thread_id = ${continued}`,
        ).toEqual([{ state: "cancelled" }]);

        // Case B: user settles thread while background monitor is running -> cancelled, never alerts.
        const settled = ThreadId.make("hold-then-settled");
        const t1 = yield* DateTime.now;
        const settledCreated = threadCreated(settled, t1);
        yield* sink.write({
          events: [
            settledCreated,
            runEvent(settled, 1, "running", t1),
            backgroundEvent(settled, t1, "running"),
            runEvent(settled, 1, "completed", t1),
          ],
        });
        yield* TestClock.adjust("2 seconds");
        const settledAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("settled-during-hold"),
              type: "thread.settled",
              threadId: settled,
              occurredAt: settledAt,
              payload: {
                ...settledCreated.payload,
                settledOverride: "settled",
                settledAt,
                updatedAt: settledAt,
              },
            },
            backgroundEvent(settled, settledAt, "completed"),
          ],
        });
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(received)).toBe(0);
        expect(yield* sql`SELECT state FROM ios_push_outbox WHERE thread_id = ${settled}`).toEqual([
          { state: "cancelled" },
        ]);
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect(
  "restarts parent completion confirmation when a child wait starts and clears mid-window",
  () =>
    Effect.gen(function* () {
      const received = yield* Queue.unbounded<string>();
      const transport = {
        request: (request: { readonly body: string }) =>
          Queue.offer(received, request.body).pipe(Effect.as({ status: 200, body: "" })),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "mid-window-phone", registration);
        yield* push.start();
        yield* TestClock.adjust("1 second");

        const parent = ThreadId.make("mid-window-parent");
        const child = ThreadId.make("mid-window-child");
        const t0 = yield* DateTime.now;
        const childCreated = threadCreated(child, t0);
        yield* sink.write({
          events: [
            threadCreated(parent, t0),
            {
              ...childCreated,
              payload: {
                ...childCreated.payload,
                lineage: {
                  rootThreadId: parent,
                  parentThreadId: parent,
                  relationshipToParent: "subagent",
                },
              },
            },
            runEvent(parent, 1, "running", t0),
            runEvent(child, 1, "running", t0),
            runEvent(parent, 1, "completed", t0),
          ],
        });
        // t=1s: child asks for approval during parent's 5s confirmation window.
        yield* TestClock.adjust("1 second");
        yield* sink.write({
          events: [
            requestEvent(child, "mid-window-child-approval", "command", yield* DateTime.now),
          ],
        });
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent needs your approval." } },
          body: { environmentId, threadId: parent },
        });
        expect(
          yield* sql`SELECT confirming FROM ios_push_outbox WHERE thread_id = ${parent} AND kind = 'completion'`,
        ).toEqual([{ confirming: 0 }]);

        // t=4s: user resolves child wait before t=5s parent due time.
        yield* TestClock.adjust("3 seconds");
        yield* sink.write({
          events: [
            requestEvent(
              child,
              "mid-window-child-approval",
              "command",
              yield* DateTime.now,
              "resolved",
            ),
          ],
        });

        // t=5s: parent must restart a fresh 5s confirmation window instead of sending immediately.
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.size(received)).toBe(0);
        expect(
          yield* sql`SELECT state, confirming FROM ios_push_outbox WHERE thread_id = ${parent} AND kind = 'completion'`,
        ).toEqual([{ state: "pending", confirming: 1 }]);

        // t=6s: continuation starts during the restarted window -> cancels parent completion.
        yield* TestClock.adjust("1 second");
        yield* sink.write({ events: [runEvent(parent, 2, "running", yield* DateTime.now)] });
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.size(received)).toBe(0);
        expect(
          yield* sql`SELECT state FROM ios_push_outbox WHERE thread_id = ${parent} AND kind = 'completion'`,
        ).toEqual([{ state: "cancelled" }]);
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect(
  "catches up live events committed after an initial latestSequence failure without replaying history",
  () =>
    Effect.gen(function* () {
      const received = yield* Queue.unbounded<string>();
      const transport = {
        request: (request: { readonly body: string }) =>
          Queue.offer(received, request.body).pipe(Effect.as({ status: 200, body: "" })),
      };
      const deps = baseDeps();
      let failLatest = true;
      let failStream = true;
      const flakyEvents = Layer.effect(
        EventSink.EventSinkV2,
        Effect.gen(function* () {
          const real = yield* EventSink.EventSinkV2;
          return EventSink.EventSinkV2.of({
            ...real,
            latestSequence: (input) => {
              if (failLatest) {
                failLatest = false;
                return Effect.fail(new EventSink.EventSinkStreamError({}));
              }
              return real.latestSequence(input);
            },
            stream: (input) => {
              if (failStream) {
                failStream = false;
                return Stream.fail(new EventSink.EventSinkStreamError({}));
              }
              return real.stream(input);
            },
          });
        }),
      );
      const layer = IosPush.layer.pipe(
        Layer.provide(ApnsClient.layerWithTransport(transport)),
        Layer.provide(
          Layer.succeed(IosPushConfig.IosPushConfig, {
            key: NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
            keyId: "TESTKEY123",
            teamId: "TESTTEAM12",
            topics: new Set([topic]),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provide(flakyEvents),
        Layer.provideMerge(deps),
      );

      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "recovery-phone", registration);

        // Historical event before push.start() must not replay on sequence-0 catch-up.
        const historical = ThreadId.make("historical-before-start");
        const before = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(historical, before),
            runEvent(historical, 1, "running", before),
            requestEvent(historical, "old-approval", "command", before),
          ],
        });

        yield* TestClock.adjust("1 second");
        yield* push.start();
        expect(failLatest).toBe(false);

        // Live event committed during the 5s retry backoff after initial latestSequence + stream failure.
        yield* TestClock.adjust("2 seconds");
        expect(failStream).toBe(false);
        const live = ThreadId.make("live-during-backoff");
        const liveAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(live, liveAt),
            runEvent(live, 1, "running", liveAt),
            requestEvent(live, "live-approval", "command", liveAt),
          ],
        });

        yield* TestClock.adjust("5 seconds");
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent needs your approval." } },
          body: { environmentId, threadId: live },
        });
        expect(yield* Queue.size(received)).toBe(0);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "retries register and remove cleanly when a conflicting device row disappears concurrently",
  () =>
    Effect.gen(function* () {
      const transport = {
        request: () => Effect.succeed({ status: 200, body: "" }),
      };
      const deps = baseDeps();
      let dropOnReadCount = 0;
      let targetInstallation = "";
      const racingSql = Layer.effect(
        SqlClient.SqlClient,
        Effect.gen(function* () {
          const real = yield* SqlClient.SqlClient;
          return new Proxy(real, {
            apply(target, thisArg, argArray) {
              const strings = argArray[0] as TemplateStringsArray | undefined;
              if (
                dropOnReadCount > 0 &&
                strings?.[0]?.includes("SELECT * FROM ios_push_devices WHERE installation_id =")
              ) {
                dropOnReadCount -= 1;
                if (dropOnReadCount === 0) {
                  return real`DELETE FROM ios_push_devices WHERE installation_id = ${targetInstallation}`.pipe(
                    Effect.andThen(real(strings, ...argArray.slice(1))),
                  );
                }
              }
              return Reflect.apply(target, thisArg, argArray);
            },
          });
        }),
      );
      const layer = IosPush.layer.pipe(
        Layer.provide(ApnsClient.layerWithTransport(transport)),
        Layer.provide(
          Layer.succeed(IosPushConfig.IosPushConfig, {
            key: NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
            keyId: "TESTKEY123",
            teamId: "TESTTEAM12",
            topics: new Set([topic]),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provide(racingSql),
        Layer.provideMerge(deps),
      );

      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sql = yield* SqlClient.SqlClient;
        const owner = yield* issuePhone();
        const caller = yield* issuePhone();

        // Register race: conflicting owner is cleaned up between initial conflict and reclaim read.
        targetInstallation = "race-register-phone";
        yield* push.register(owner.principal, targetInstallation, registration);
        dropOnReadCount = 1;
        yield* push.register(caller.principal, targetInstallation, registration);
        expect(dropOnReadCount).toBe(0);
        expect(
          yield* sql`SELECT session_id FROM ios_push_devices WHERE installation_id = ${targetInstallation}`,
        ).toEqual([{ session_id: caller.principal.sessionId }]);

        // Remove race: conflicting owner is cleaned up between store.remove's read and reclaim read.
        targetInstallation = "race-remove-phone";
        yield* push.register(owner.principal, targetInstallation, registration);
        dropOnReadCount = 2;
        yield* push.remove(caller.principal, targetInstallation);
        expect(dropOnReadCount).toBe(0);
        expect(
          yield* sql`SELECT session_id FROM ios_push_devices WHERE installation_id = ${targetInstallation}`,
        ).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "tracks provider-reported holds, ignores non-holding commands, and preserves confirmation resets across APNs retries",
  () =>
    Effect.gen(function* () {
      type Response = { status: number; body: string };
      const pending = yield* Queue.unbounded<{
        body: string;
        reply: Deferred.Deferred<Response>;
      }>();
      let holdNext = false;
      const received = yield* Queue.unbounded<string>();
      const transport = {
        request: (request: { readonly body: string }) =>
          Effect.gen(function* () {
            if (holdNext) {
              holdNext = false;
              const reply = yield* Deferred.make<Response>();
              yield* Queue.offer(pending, { body: request.body, reply });
              return yield* Deferred.await(reply);
            }
            yield* Queue.offer(received, request.body);
            return { status: 200, body: "" };
          }),
      };
      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "hold-rules-phone", registration);
        yield* push.start();
        yield* TestClock.adjust("1 second");

        // 1. Provider-reported awaited monitor starts at 1s and clears at 4s -> restarts confirmation at 5s.
        const monitored = ThreadId.make("provider-hold-thread");
        const providerThreadId = ProviderThreadId.make("provider-hold-pt");
        const t0 = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(monitored, t0),
            runEvent(monitored, 1, "running", t0),
            runEvent(monitored, 1, "completed", t0),
          ],
        });
        yield* TestClock.adjust("1 second");
        const t1 = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("provider-hold-add"),
              type: "provider-thread.updated",
              threadId: monitored,
              occurredAt: t1,
              payload: {
                id: providerThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: provider,
                providerSessionId: null,
                appThreadId: monitored,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [{ taskId: "watch-1", kind: "monitor", awaited: true }],
                createdAt: t1,
                updatedAt: t1,
              },
            },
          ],
        });
        expect(
          yield* sql`SELECT confirming FROM ios_push_outbox WHERE thread_id = ${monitored}`,
        ).toEqual([{ confirming: 0 }]);
        yield* TestClock.adjust("3 seconds");
        const t4 = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("provider-hold-clear"),
              type: "provider-thread.updated",
              threadId: monitored,
              occurredAt: t4,
              payload: {
                id: providerThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: provider,
                providerSessionId: null,
                appThreadId: monitored,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt: t1,
                updatedAt: t4,
              },
            },
          ],
        });
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.size(received)).toBe(0);
        expect(
          yield* sql`SELECT state, confirming FROM ios_push_outbox WHERE thread_id = ${monitored}`,
        ).toEqual([{ state: "pending", confirming: 1 }]);
        yield* TestClock.adjust("5 seconds");
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent finished its run." } },
          body: { environmentId, threadId: monitored },
        });

        // 2. Non-holding unawaited command updates must not reset confirmation or delay completion.
        const unawaited = ThreadId.make("unawaited-cmd-thread");
        const u0 = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(unawaited, u0),
            runEvent(unawaited, 1, "running", u0),
            runEvent(unawaited, 1, "completed", u0),
          ],
        });
        yield* TestClock.adjust("2 seconds");
        const u2 = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("unawaited-cmd-running"),
              type: "turn-item.updated",
              threadId: unawaited,
              occurredAt: u2,
              payload: {
                id: TurnItemId.make("unawaited-cmd"),
                threadId: unawaited,
                runId: RunId.make(`${unawaited}-run-1`),
                nodeId: NodeId.make("unawaited-cmd-node"),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                type: "command_execution",
                status: "running",
                title: "dev server",
                input: "vp dev",
                startedAt: u2,
                updatedAt: u2,
                completedAt: null,
              },
            },
          ],
        });
        expect(
          yield* sql`SELECT confirming FROM ios_push_outbox WHERE thread_id = ${unawaited}`,
        ).toEqual([{ confirming: 1 }]);
        yield* TestClock.adjust("3 seconds");
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent finished its run." } },
          body: { environmentId, threadId: unawaited },
        });

        // 3. APNs retry must preserve a concurrent confirmation reset written while in flight.
        const retryParent = ThreadId.make("retry-reset-parent");
        const retryChild = ThreadId.make("retry-reset-child");
        const r0 = yield* DateTime.now;
        const retryChildCreated = threadCreated(retryChild, r0);
        yield* sink.write({
          events: [
            threadCreated(retryParent, r0),
            {
              ...retryChildCreated,
              payload: {
                ...retryChildCreated.payload,
                lineage: {
                  rootThreadId: retryParent,
                  parentThreadId: retryParent,
                  relationshipToParent: "subagent",
                },
              },
            },
            runEvent(retryParent, 1, "running", r0),
            runEvent(retryChild, 1, "running", r0),
            runEvent(retryParent, 1, "completed", r0),
          ],
        });
        holdNext = true;
        yield* TestClock.adjust("5 seconds");
        const inFlight = yield* Queue.take(pending);
        // While parent completion send is in flight, child asks for approval -> resets confirming to 0.
        yield* sink.write({
          events: [
            requestEvent(retryChild, "retry-child-approval", "command", yield* DateTime.now),
          ],
        });
        expect(
          yield* sql`SELECT confirming FROM ios_push_outbox WHERE thread_id = ${retryParent} AND kind = 'completion'`,
        ).toEqual([{ confirming: 0 }]);
        // APNs returns retryable 503 -> retry update must NOT overwrite confirming back to 1.
        yield* Deferred.succeed(inFlight.reply, { status: 503, body: "" });
        // Child approval delivers immediately; resolve child wait before the 1s retry fires.
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent needs your approval." } },
          body: { environmentId, threadId: retryParent },
        });
        expect(
          yield* sql`SELECT state, confirming, attempts FROM ios_push_outbox WHERE thread_id = ${retryParent} AND kind = 'completion'`,
        ).toEqual([{ state: "pending", confirming: 0, attempts: 1 }]);
        yield* sink.write({
          events: [
            requestEvent(
              retryChild,
              "retry-child-approval",
              "command",
              yield* DateTime.now,
              "resolved",
            ),
          ],
        });
        // Retry at +1s must restart a fresh 5s confirmation window instead of sending immediately.
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.size(received)).toBe(0);
        expect(
          yield* sql`SELECT state, confirming FROM ios_push_outbox WHERE thread_id = ${retryParent} AND kind = 'completion'`,
        ).toEqual([{ state: "pending", confirming: 1 }]);
        yield* TestClock.adjust("5 seconds");
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent finished its run." } },
          body: { environmentId, threadId: retryParent },
        });
      }).pipe(Effect.provide(fixture(transport)));
    }),
);

it.effect(
  "resets confirmation when a delayed observer processes a provider hold after it already cleared",
  () =>
    Effect.gen(function* () {
      const received = yield* Queue.unbounded<string>();
      const transport = {
        request: (request: { readonly body: string }) =>
          Queue.offer(received, request.body).pipe(Effect.as({ status: 200, body: "" })),
      };
      const releaseHoldEvent = yield* Deferred.make<void>();
      let pausedHoldEvent = false;
      const deps = baseDeps();
      const delayedEvents = Layer.effect(
        EventSink.EventSinkV2,
        Effect.gen(function* () {
          const real = yield* EventSink.EventSinkV2;
          return EventSink.EventSinkV2.of({
            ...real,
            stream: (input) =>
              real.stream(input).pipe(
                Stream.mapEffect((entry) =>
                  entry.event.id === EventId.make("delayed-provider-hold-add")
                    ? Effect.sync(() => {
                        pausedHoldEvent = true;
                      }).pipe(Effect.andThen(Deferred.await(releaseHoldEvent)), Effect.as(entry))
                    : Effect.succeed(entry),
                ),
              ),
          });
        }),
      );
      const layer = IosPush.layer.pipe(
        Layer.provide(ApnsClient.layerWithTransport(transport)),
        Layer.provide(
          Layer.succeed(IosPushConfig.IosPushConfig, {
            key: NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
            keyId: "TESTKEY123",
            teamId: "TESTTEAM12",
            topics: new Set([topic]),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provide(delayedEvents),
        Layer.provideMerge(deps),
      );

      yield* Effect.gen(function* () {
        const push = yield* IosPush.IosPush;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const { principal } = yield* issuePhone();
        yield* push.register(principal, "delayed-observer-phone", registration);
        yield* push.start();
        yield* TestClock.adjust("1 second");

        const thread = ThreadId.make("delayed-hold-thread");
        const providerThreadId = ProviderThreadId.make("delayed-hold-pt");
        const t0 = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(thread, t0),
            runEvent(thread, 1, "running", t0),
            runEvent(thread, 1, "completed", t0),
          ],
        });

        // t=1s: provider hold starts; observer pauses before reading it.
        yield* TestClock.adjust("1 second");
        const t1 = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("delayed-provider-hold-add"),
              type: "provider-thread.updated",
              threadId: thread,
              occurredAt: t1,
              payload: {
                id: providerThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: provider,
                providerSessionId: null,
                appThreadId: thread,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [
                  { taskId: "watch-delayed", kind: "monitor", awaited: true },
                ],
                createdAt: t1,
                updatedAt: t1,
              },
            },
          ],
        });

        // t=4s: provider hold clears in ProjectionStore before observer processes the start event.
        yield* TestClock.adjust("3 seconds");
        const t4 = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("delayed-provider-hold-clear"),
              type: "provider-thread.updated",
              threadId: thread,
              occurredAt: t4,
              payload: {
                id: providerThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: provider,
                providerSessionId: null,
                appThreadId: thread,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt: t1,
                updatedAt: t4,
              },
            },
          ],
        });

        // t=4.5s: observer finally resumes and processes start + clear against the cleared snapshot.
        yield* TestClock.adjust("500 millis");
        expect(pausedHoldEvent).toBe(true);
        yield* Deferred.succeed(releaseHoldEvent, undefined);
        yield* TestClock.adjust("500 millis");
        expect(yield* Queue.size(received)).toBe(0);
        expect(
          yield* sql`SELECT state, confirming FROM ios_push_outbox WHERE thread_id = ${thread}`,
        ).toEqual([{ state: "pending", confirming: 1 }]);

        yield* TestClock.adjust("5 seconds");
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent finished its run." } },
          body: { environmentId, threadId: thread },
        });

        // Awaited monitor updates must not delay a failed run's confirmation.
        const failed = ThreadId.make("failed-with-monitor");
        const failedPt = ProviderThreadId.make("failed-with-monitor-pt");
        const f0 = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreated(failed, f0),
            runEvent(failed, 1, "running", f0),
            runEvent(failed, 1, "failed", f0),
          ],
        });
        yield* TestClock.adjust("1 second");
        const f1 = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("failed-thread-monitor-update"),
              type: "provider-thread.updated",
              threadId: failed,
              occurredAt: f1,
              payload: {
                id: failedPt,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: provider,
                providerSessionId: null,
                appThreadId: failed,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [
                  { taskId: "watch-failed", kind: "monitor", awaited: true },
                ],
                createdAt: f1,
                updatedAt: f1,
              },
            },
          ],
        });
        expect(
          yield* sql`SELECT confirming FROM ios_push_outbox WHERE thread_id = ${failed}`,
        ).toEqual([{ confirming: 1 }]);
        yield* TestClock.adjust("4 seconds");
        expect(JSON.parse(yield* Queue.take(received))).toMatchObject({
          aps: { alert: { body: "An agent run failed." } },
          body: { environmentId, threadId: failed },
        });
      }).pipe(Effect.provide(layer));
    }),
);
