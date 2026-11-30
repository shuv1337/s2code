// @effect-diagnostics-next-line nodeBuiltinImport:off -- Verify P1363 signatures using an ephemeral P-256 keypair.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
        expect(yield* client.send(delivery)).toEqual({ kind: "topic-rejected" });
        expect(yield* client.send(delivery)).toEqual({ kind: "invalid-provider-token" });
        yield* TestClock.adjust("45 minutes");
        expect(yield* client.send(delivery)).toEqual({ kind: "retry" });
        yield* TestClock.adjust("15 minutes");
        expect(yield* client.send(delivery)).toEqual({ kind: "permanent" });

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
