// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verify P1363 signatures and HTTP/2 session eviction with node builtins.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import type * as NodeHttp2 from "node:http2";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ApnsClient from "./ApnsClient.ts";
import { IosPushConfig } from "./config.ts";

it.effect(
  "signs and caches ES256 JWTs, routes by installation and refreshes an expired token",
  () =>
    Effect.gen(function* () {
      const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
        namedCurve: "prime256v1",
      });
      const topic = "dev.s2code.mobile";
      const requests: Parameters<ApnsClient.ApnsTransport["Service"]["request"]>[0][] = [];
      const replies = [
        { status: 200, body: "" },
        { status: 403, body: '{"reason":"ExpiredProviderToken"}' },
        { status: 410, body: '{"reason":"Unregistered","timestamp":1000}' },
        { status: 429, body: "" },
        { status: 503, body: "" },
        { status: 400, body: '{"reason":"BadDeviceToken"}' },
        { status: 400, body: '{"reason":"DeviceTokenNotForTopic"}' },
        { status: 403, body: '{"reason":"InvalidProviderToken"}' },
      ];
      const transport = ApnsClient.layerWithTransport({
        request: (request) =>
          Effect.sync(() => {
            requests.push(request);
            return replies.shift();
          }).pipe(
            Effect.filterOrFail(
              (reply) => reply !== undefined,
              () => new ApnsClient.ApnsTransportError({ cause: new Error("fixture disconnected") }),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const client = yield* ApnsClient.ApnsClient;
        const delivery = {
          token: "aa".repeat(32),
          topic,
          apsEnvironment: "sandbox" as const,
          notificationId: "1".repeat(64),
          expiresAt: 3_600_000,
          payload: "{}",
        };
        expect(yield* client.send(delivery)).toEqual({ kind: "delivered" });
        expect(yield* client.send({ ...delivery, apsEnvironment: "production" })).toEqual({
          kind: "retry",
        });
        yield* TestClock.adjust("1 second");
        expect(yield* client.send(delivery)).toEqual({ kind: "unregistered", invalidatedAt: 1000 });
        expect(yield* client.send(delivery)).toEqual({ kind: "retry" });
        expect(yield* client.send(delivery)).toEqual({ kind: "retry" });
        expect(yield* client.send(delivery)).toEqual({
          kind: "bad-device-token",
          invalidatedAt: undefined,
        });
        expect(yield* client.send(delivery)).toEqual({ kind: "device-rejected" });
        expect(yield* client.send(delivery)).toEqual({ kind: "invalid-provider-token" });
        yield* TestClock.adjust("45 minutes");
        expect(yield* client.send(delivery)).toEqual({ kind: "retry" });
        yield* TestClock.adjust("15 minutes");
        expect(yield* client.send(delivery)).toEqual({ kind: "discarded" });

        expect(requests).toHaveLength(9);
        expect(requests[0]).toMatchObject({
          gateway: "https://api.sandbox.push.apple.com",
          headers: {
            ":method": "POST",
            ":path": `/3/device/${delivery.token}`,
            "apns-topic": topic,
            "apns-expiration": "3600",
            "apns-push-type": "alert",
            "apns-priority": "10",
          },
        });
        expect(requests[1]?.gateway).toBe("https://api.push.apple.com");
        const jwt = (index: number) =>
          String(requests[index]?.headers.authorization).slice("bearer ".length);
        expect(jwt(0)).toBe(jwt(1));
        expect(jwt(2)).not.toBe(jwt(1));
        expect(jwt(2)).toBe(jwt(3));
        expect(jwt(8)).not.toBe(jwt(3));
        const [header = "", claims = "", signature = ""] = jwt(2).split(".");
        expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
          alg: "ES256",
          kid: "TESTKEY123",
        });
        expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
          iss: "TESTTEAM12",
          iat: 1,
        });
        const bytes = Buffer.from(signature, "base64url");
        expect(bytes).toHaveLength(64);
        expect(
          NodeCrypto.verify(
            "sha256",
            Buffer.from(`${header}.${claims}`),
            {
              key: publicKey,
              dsaEncoding: "ieee-p1363",
            },
            bytes,
          ),
        ).toBe(true);
      }).pipe(
        Effect.provide(
          transport.pipe(
            Layer.provide(
              Layer.succeed(IosPushConfig, {
                key: privateKey,
                keyId: "TESTKEY123",
                teamId: "TESTTEAM12",
                topics: new Set([topic]),
              }),
            ),
          ),
        ),
      );
    }),
);

function makeFakeHttp2Session(
  mode: "stalled-handshake" | "stalled-established" | "healthy" | "mixed",
) {
  let closed = false;
  let destroyed = false;
  let closeCalls = 0;
  let destroyCalls = 0;
  let streamCount = 0;
  const streams = new Map<number, NodeEvents.EventEmitter>();
  const session = Object.assign(new NodeEvents.EventEmitter(), {
    get closed() {
      return closed;
    },
    get destroyed() {
      return destroyed;
    },
    setTimeout: () => session,
    close: () => {
      closeCalls += 1;
      closed = true;
      session.emit("close");
    },
    destroy: () => {
      destroyCalls += 1;
      destroyed = true;
      closed = true;
      session.emit("close");
    },
    request: () => {
      streamCount += 1;
      const currentStream = streamCount;
      let streamClosed = false;
      const stream = Object.assign(new NodeEvents.EventEmitter(), {
        get closed() {
          return streamClosed;
        },
        get destroyed() {
          return streamClosed;
        },
        setEncoding: () => stream,
        close: () => {
          streamClosed = true;
          stream.emit("close");
        },
        destroy: (err?: Error) => {
          streamClosed = true;
          if (err) stream.emit("error", err);
          stream.emit("close");
        },
        end: () => {
          if (mode === "healthy") {
            queueMicrotask(() => {
              stream.emit("response", { ":status": 200 });
              stream.emit("end");
            });
          } else if (mode === "stalled-established" || mode === "mixed") {
            session.emit("connect");
          }
        },
      });
      streams.set(currentStream, stream);
      return stream;
    },
  });
  return {
    session: session as unknown as NodeHttp2.ClientHttp2Session,
    completeStream: (index: number) => {
      const stream = streams.get(index);
      if (stream && !destroyed) {
        stream.emit("response", { ":status": 200 });
        stream.emit("end");
      }
    },
    stats: () => ({ closeCalls, destroyCalls, destroyed, closed, streamCount }),
  };
}

it.effect("evicts and destroys stalled handshake and dead HTTP/2 sessions on timeout", () =>
  Effect.gen(function* () {
    const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const topic = "dev.s2code.mobile";
    const first = makeFakeHttp2Session("stalled-handshake");
    const second = makeFakeHttp2Session("stalled-established");
    const third = makeFakeHttp2Session("healthy");
    const queue = [first, second, third];
    const delivery = {
      token: "aa".repeat(32),
      topic,
      apsEnvironment: "sandbox" as const,
      notificationId: "2".repeat(64),
      expiresAt: 3_600_000,
      payload: "{}",
    };

    const layer = ApnsClient.layerWithTransportLayer(
      ApnsClient.makeNodeTransport({
        connect: () => {
          const next = queue.shift();
          if (!next) throw new Error("No fake HTTP/2 session remaining");
          return next.session;
        },
      }),
    ).pipe(
      Layer.provide(
        Layer.succeed(IosPushConfig, {
          key: privateKey,
          keyId: "TESTKEY123",
          teamId: "TESTTEAM12",
          topics: new Set([topic]),
        }),
      ),
    );

    yield* Effect.gen(function* () {
      const client = yield* ApnsClient.ApnsClient;

      const f1 = yield* Effect.forkChild(client.send(delivery));
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(f1)).toEqual({ kind: "retry" });
      expect(first.stats().destroyCalls).toBeGreaterThan(0);

      const f2 = yield* Effect.forkChild(client.send(delivery));
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(f2)).toEqual({ kind: "retry" });
      expect(second.stats().destroyCalls).toBeGreaterThan(0);

      expect(yield* client.send(delivery)).toEqual({ kind: "delivered" });
      expect(third.stats().streamCount).toBe(1);
    }).pipe(Effect.provide(layer));

    expect(third.stats().destroyCalls).toBeGreaterThan(0);
  }),
);

it.effect(
  "gracefully closes established HTTP/2 sessions when another concurrent stream is active",
  () =>
    Effect.gen(function* () {
      const mixed = makeFakeHttp2Session("mixed");
      const transportLayer = ApnsClient.makeNodeTransport({
        connect: () => mixed.session,
      });
      yield* Effect.gen(function* () {
        const transport = yield* ApnsClient.ApnsTransport;
        const req = {
          gateway: "https://api.sandbox.push.apple.com" as const,
          headers: { ":method": "POST", ":path": "/3/device/aa" },
          body: "{}",
        };
        const hung = yield* Effect.forkChild(
          transport.request(req).pipe(
            Effect.timeout("5 millis"),
            Effect.orElseSucceed(() => null),
          ),
        );
        const healthy = yield* Effect.forkChild(transport.request(req));
        yield* Effect.yieldNow;
        yield* TestClock.adjust("5 millis");
        expect(yield* Fiber.join(hung)).toBeNull();
        expect(mixed.stats().closeCalls).toBeGreaterThan(0);
        expect(mixed.stats().destroyCalls).toBe(0);
        mixed.completeStream(2);
        expect(yield* Fiber.join(healthy)).toEqual({ status: 200, body: "" });
      }).pipe(Effect.provide(transportLayer));
    }),
);
