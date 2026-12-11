// oxlint-disable-next-line effecttsgo/node-builtin-import -- APNs requires ES256 signatures in P1363 format.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { IosPushConfig } from "./config.ts";

const gateways = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
} as const;
type Gateway = (typeof gateways)[keyof typeof gateways];

interface Request {
  readonly gateway: Gateway;
  readonly headers: NodeHttp2.OutgoingHttpHeaders;
  readonly body: string;
}

interface Response {
  readonly status: number;
  readonly body: string;
}

export class ApnsTransportError extends Schema.TaggedError<ApnsTransportError>()(
  "ApnsTransportError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return "APNs transport failed.";
  }
}

export class ApnsTransport extends Context.Service<
  ApnsTransport,
  { readonly request: (request: Request) => Effect.Effect<Response, ApnsTransportError> }
>()("t3/iosPush/ApnsClient/ApnsTransport") {}

interface CachedSession {
  readonly connection: NodeHttp2.ClientHttp2Session;
  connected: boolean;
  activeStreams: number;
}

export const makeNodeTransport = (options?: {
  readonly connect?: (authority: string) => NodeHttp2.ClientHttp2Session;
  readonly idleTimeoutMs?: number;
}) =>
  Layer.effect(
    ApnsTransport,
    Effect.gen(function* () {
      const connect = options?.connect ?? ((authority: string) => NodeHttp2.connect(authority));
      const idleTimeoutMs = options?.idleTimeoutMs ?? 60_000;
      const sessions = new Map<Gateway, CachedSession>();
      const connections = new Set<NodeHttp2.ClientHttp2Session>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const session of connections) session.destroy();
          sessions.clear();
          connections.clear();
        }),
      );

      const evict = (gateway: Gateway, entry: CachedSession) => {
        if (sessions.get(gateway) === entry) sessions.delete(gateway);
      };

      const request = Effect.fn("ApnsTransport.request")(function (input: Request) {
        return Effect.callback<Response, ApnsTransportError>((resume) => {
          let entry = sessions.get(input.gateway);
          try {
            if (!entry || entry.connection.closed || entry.connection.destroyed) {
              const connection = connect(input.gateway);
              entry = { connection, connected: false, activeStreams: 0 };
              const current = entry;
              sessions.set(input.gateway, current);
              connections.add(connection);
              connection.once("connect", () => {
                current.connected = true;
              });
              connection.setTimeout(idleTimeoutMs, () => {
                evict(input.gateway, current);
                if (!current.connected || current.activeStreams === 0) {
                  connection.destroy();
                } else {
                  connection.close();
                }
              });
              connection.on("error", () => {
                evict(input.gateway, current);
                connection.destroy();
              });
              connection.on("goaway", () => {
                evict(input.gateway, current);
                connection.close();
              });
              connection.once("close", () => {
                connections.delete(connection);
                evict(input.gateway, current);
              });
            }
            const activeEntry = entry;
            const stream = activeEntry.connection.request(input.headers);
            activeEntry.activeStreams += 1;
            let released = false;
            const releaseStream = () => {
              if (released) return;
              released = true;
              activeEntry.activeStreams = Math.max(0, activeEntry.activeStreams - 1);
            };
            let status: number | undefined;
            let body = "";
            stream.setEncoding("utf8");
            stream.on("response", (headers) => {
              activeEntry.connected = true;
              status = headers[":status"];
            });
            stream.on("data", (chunk: string) => {
              body += chunk;
              if (body.length > 4096)
                stream.destroy(new Error("APNs response exceeded the size limit."));
            });
            stream.on("error", (cause) => {
              releaseStream();
              resume(Effect.fail(new ApnsTransportError({ cause })));
            });
            stream.on("end", () => {
              releaseStream();
              if (status !== undefined) resume(Effect.succeed({ status, body }));
            });
            stream.on("close", () => {
              releaseStream();
              resume(
                Effect.fail(
                  new ApnsTransportError({
                    cause: new Error("APNs stream closed before a response."),
                  }),
                ),
              );
            });
            stream.end(input.body);
            return Effect.sync(() => {
              releaseStream();
              if (!stream.closed && !stream.destroyed) {
                stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
              }
              // Evict on timeout/interruption so stalled handshakes or silently dropped sockets never pin retries.
              evict(input.gateway, activeEntry);
              if (!activeEntry.connected || activeEntry.activeStreams === 0) {
                activeEntry.connection.destroy();
              } else {
                activeEntry.connection.close();
              }
            });
          } catch (cause) {
            if (entry) {
              evict(input.gateway, entry);
              entry.connection.destroy();
            }
            resume(Effect.fail(new ApnsTransportError({ cause })));
          }
        });
      });
      return ApnsTransport.of({ request });
    }),
  );

const layerTransport = makeNodeTransport();

type ApnsResult =
  | {
      readonly kind:
        | "delivered"
        | "retry"
        | "throttled"
        | "permanent"
        | "discarded"
        | "device-rejected"
        | "topic-rejected"
        | "invalid-provider-token";
    }
  | {
      readonly kind: "unregistered" | "bad-device-token";
      readonly invalidatedAt: number | undefined;
    };

type ReasonClass =
  | Exclude<ApnsResult["kind"], "delivered" | "discarded">
  | "expired-provider-token";

// Every reason Apple documents, classified by what it blames:
// https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns
const reasonClasses: Readonly<Record<string, ReasonClass>> = {
  // The request this host built, so it counts toward the route like any unexplained failure.
  BadCollapseId: "permanent",
  BadExpirationDate: "permanent",
  BadMessageId: "permanent",
  BadPath: "permanent",
  BadPriority: "permanent",
  DuplicateHeaders: "permanent",
  InvalidPushType: "permanent",
  MethodNotAllowed: "permanent",
  MissingDeviceToken: "permanent",
  PayloadEmpty: "permanent",
  PayloadTooLarge: "permanent",
  // One phone; its peers on the route are unaffected.
  BadDeviceToken: "bad-device-token",
  DeviceTokenNotForTopic: "device-rejected",
  ExpiredToken: "unregistered",
  Unregistered: "unregistered",
  TooManyRequests: "throttled",
  // The route's topic.
  BadTopic: "topic-rejected",
  MissingTopic: "topic-rejected",
  TopicDisallowed: "topic-rejected",
  // The route's signing key or certificate.
  BadCertificate: "invalid-provider-token",
  BadCertificateEnvironment: "invalid-provider-token",
  BadEnvironmentKeyIdInToken: "invalid-provider-token",
  Forbidden: "invalid-provider-token",
  InvalidProviderToken: "invalid-provider-token",
  MissingProviderToken: "invalid-provider-token",
  UnrelatedKeyIdInToken: "invalid-provider-token",
  ExpiredProviderToken: "expired-provider-token",
  // Transient on Apple's side or ours, and counted toward the route like a transport timeout.
  IdleTimeout: "retry",
  InternalServerError: "retry",
  ServiceUnavailable: "retry",
  Shutdown: "retry",
  TooManyProviderTokenUpdates: "retry",
};
const failuresBeforeWithdrawingClaims = 3;

type Route = Pick<IosPushRegistration, "topic" | "apsEnvironment">;
const routeKey = (route: Route) => `${route.apsEnvironment}:${route.topic}`;

// `apns-expiration` is whole seconds, so an alert is undeliverable once the clock reaches that second.
export const isExpired = (expiresAt: number, now: number) =>
  Math.floor(now / 1000) >= Math.floor(expiresAt / 1000);

interface Delivery extends Route, Pick<IosPushRegistration, "token"> {
  readonly notificationId: string;
  readonly expiresAt: number;
  readonly payload: string;
}

export class ApnsClient extends Context.Service<
  ApnsClient,
  {
    readonly send: (input: Delivery) => Effect.Effect<ApnsResult>;
    readonly canClaim: (route: Route) => boolean;
  }
>()("t3/iosPush/ApnsClient") {}

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      reason: Schema.optionalKey(Schema.String),
      timestamp: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
);

const layerClient = Layer.effect(
  ApnsClient,
  Effect.gen(function* () {
    const config = yield* IosPushConfig;
    const transport = yield* ApnsTransport;
    let cached: { token: string; issuedAt: number } | undefined;
    // Health is per route, including InvalidProviderToken: an APNs key can be scoped to one topic
    // or environment, so a rejection on one route says nothing about the others.
    const failuresByRoute = new Map<string, number>();
    const canClaim = (route: Route) =>
      config?.topics.has(route.topic) === true &&
      (failuresByRoute.get(routeKey(route)) ?? 0) < failuresBeforeWithdrawingClaims;

    const send = Effect.fn("ApnsClient.send")(
      function* (input: Delivery): Effect.fn.Return<ApnsResult> {
        if (!config?.topics.has(input.topic)) return { kind: "topic-rejected" };
        const now = yield* Clock.currentTimeMillis;
        const issuedAt = Math.floor(now / 1000);
        const expiration = Math.floor(input.expiresAt / 1000);
        if (isExpired(input.expiresAt, now) || Buffer.byteLength(input.payload) > 4096)
          return { kind: "discarded" };

        if (!cached || issuedAt < cached.issuedAt || issuedAt - cached.issuedAt >= 45 * 60) {
          const encode = (value: object) =>
            Buffer.from(JSON.stringify(value)).toString("base64url");
          const header = encode({ alg: "ES256", kid: config.keyId });
          const claims = encode({ iss: config.teamId, iat: issuedAt });
          const unsigned = `${header}.${claims}`;
          const signature = NodeCrypto.sign("sha256", Buffer.from(unsigned), {
            key: config.key,
            dsaEncoding: "ieee-p1363",
          });
          cached = { token: `${unsigned}.${signature.toString("base64url")}`, issuedAt };
        }
        const sentToken = cached;
        const response = yield* transport
          .request({
            gateway: gateways[input.apsEnvironment],
            headers: {
              ":method": "POST",
              ":path": `/3/device/${input.token}`,
              authorization: `bearer ${sentToken.token}`,
              "content-type": "application/json",
              "apns-topic": input.topic,
              "apns-priority": "10",
              "apns-push-type": "alert",
              "apns-expiration": String(expiration),
              "apns-collapse-id": input.notificationId,
              [NodeHttp2.sensitiveHeaders]: [":path", "authorization"],
            },
            body: input.payload,
          })
          .pipe(
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => null),
          );
        if (response === null || response.status >= 500) return { kind: "retry" };
        if (response.status === 200) return { kind: "delivered" };
        const failure = decodeFailure(response.body).valueOrUndefined;
        const reason = failure?.reason;
        const reasonClass =
          reason !== undefined && Object.hasOwn(reasonClasses, reason)
            ? reasonClasses[reason]
            : undefined;
        // Apple reserves 403 for credential errors, so a proxy page or an unlisted reason is one too.
        if (response.status === 403 && reasonClass !== "expired-provider-token") {
          return { kind: "invalid-provider-token" };
        }
        switch (reasonClass) {
          case undefined:
            // Never blame the phone for a reason we cannot read: retry, and count it toward the route.
            return { kind: "retry" };
          case "expired-provider-token":
            if (cached === sentToken) cached = undefined;
            return { kind: "retry" };
          case "unregistered":
          case "bad-device-token":
            return { kind: reasonClass, invalidatedAt: failure?.timestamp };
          default:
            return { kind: reasonClass };
        }
      },
      (send, input) =>
        send.pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (!config?.topics.has(input.topic) || result.kind === "discarded") return;
              const key = routeKey(input);
              if (result.kind === "delivered") {
                failuresByRoute.delete(key);
                return;
              }
              // Only results that name one phone are exempt; anything unexplained counts so the
              // route fails safe to the relay after repeated failures.
              if (
                result.kind === "unregistered" ||
                result.kind === "bad-device-token" ||
                result.kind === "device-rejected" ||
                result.kind === "throttled"
              ) {
                return;
              }
              const terminal =
                result.kind === "invalid-provider-token" || result.kind === "topic-rejected";
              const failures = (failuresByRoute.get(key) ?? 0) + 1;
              failuresByRoute.set(
                key,
                terminal
                  ? failuresBeforeWithdrawingClaims
                  : Math.min(failures, failuresBeforeWithdrawingClaims),
              );
            }),
          ),
        ),
    );
    return ApnsClient.of({ send, canClaim });
  }),
);

export const layer = layerClient.pipe(Layer.provide(layerTransport));

export const layerWithTransport = (transport: ApnsTransport["Service"]) =>
  layerClient.pipe(Layer.provide(Layer.succeed(ApnsTransport, transport)));

export const layerWithTransportLayer = <E, R>(transportLayer: Layer.Layer<ApnsTransport, E, R>) =>
  layerClient.pipe(Layer.provide(transportLayer));
