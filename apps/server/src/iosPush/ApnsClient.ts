// @effect-diagnostics-next-line nodeBuiltinImport:off -- APNs requires ES256 signatures in P1363 format.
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

const layerTransport = Layer.effect(
  ApnsTransport,
  Effect.gen(function* () {
    const sessions = new Map<Gateway, NodeHttp2.ClientHttp2Session>();
    const connections = new Set<NodeHttp2.ClientHttp2Session>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const session of connections) session.destroy();
      }),
    );

    const request = Effect.fn("ApnsTransport.request")(function (input: Request) {
      return Effect.callback<Response, ApnsTransportError>((resume) => {
        let session = sessions.get(input.gateway);
        try {
          if (!session || session.closed || session.destroyed) {
            const connection = NodeHttp2.connect(input.gateway);
            sessions.set(input.gateway, connection);
            connections.add(connection);
            connection.on("error", () => connection.destroy());
            connection.on("goaway", () => connection.close());
            connection.once("close", () => {
              connections.delete(connection);
              if (sessions.get(input.gateway) === connection) sessions.delete(input.gateway);
            });
            session = connection;
          }
          const stream = session.request(input.headers);
          let status: number | undefined;
          let body = "";
          stream.setEncoding("utf8");
          stream.on("response", (headers) => {
            status = headers[":status"];
          });
          stream.on("data", (chunk: string) => {
            body += chunk;
            if (body.length > 4096)
              stream.destroy(new Error("APNs response exceeded the size limit."));
          });
          stream.on("error", (cause) => resume(Effect.fail(new ApnsTransportError({ cause }))));
          stream.on("end", () => {
            if (status !== undefined) resume(Effect.succeed({ status, body }));
          });
          stream.on("close", () =>
            resume(
              Effect.fail(
                new ApnsTransportError({
                  cause: new Error("APNs stream closed before a response."),
                }),
              ),
            ),
          );
          stream.end(input.body);
          return Effect.sync(() => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
        } catch (cause) {
          resume(Effect.fail(new ApnsTransportError({ cause })));
        }
      });
    });
    return ApnsTransport.of({ request });
  }),
);

type ApnsResult =
  | { readonly kind: "delivered" | "retry" | "permanent" }
  | {
      readonly kind: "unregistered" | "bad-device-token";
      readonly invalidatedAt: number | undefined;
    }
  | { readonly kind: "topic-rejected" | "invalid-provider-token" };

interface Delivery extends Pick<IosPushRegistration, "token" | "topic" | "apsEnvironment"> {
  readonly notificationId: string;
  readonly expiresAt: number;
  readonly payload: string;
}

export class ApnsClient extends Context.Service<
  ApnsClient,
  { readonly send: (input: Delivery) => Effect.Effect<ApnsResult> }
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

    const send = Effect.fn("ApnsClient.send")(function* (
      input: Delivery,
    ): Effect.fn.Return<ApnsResult> {
      if (!config?.topics.has(input.topic)) return { kind: "topic-rejected" };
      const now = yield* Clock.currentTimeMillis;
      const issuedAt = Math.floor(now / 1000);
      const expiration = Math.floor(input.expiresAt / 1000);
      if (issuedAt >= expiration || Buffer.byteLength(input.payload) > 4096)
        return { kind: "permanent" };

      if (!cached || issuedAt < cached.issuedAt || issuedAt - cached.issuedAt >= 45 * 60) {
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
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
      if (response === null || response.status === 429 || response.status >= 500)
        return { kind: "retry" };
      if (response.status === 200) return { kind: "delivered" };
      const failure = decodeFailure(response.body).valueOrUndefined;
      if (response.status === 410 && failure?.reason === "Unregistered") {
        return { kind: "unregistered", invalidatedAt: failure.timestamp };
      }
      if (response.status === 400 && failure?.reason === "BadDeviceToken") {
        return { kind: "bad-device-token", invalidatedAt: failure.timestamp };
      }
      if (
        response.status === 400 &&
        (failure?.reason === "TopicDisallowed" || failure?.reason === "DeviceTokenNotForTopic")
      ) {
        return { kind: "topic-rejected" };
      }
      if (response.status === 403 && failure?.reason === "InvalidProviderToken") {
        return { kind: "invalid-provider-token" };
      }
      if (response.status === 403 && failure?.reason === "ExpiredProviderToken") {
        if (cached === sentToken) cached = undefined;
        return { kind: "retry" };
      }
      return { kind: "permanent" };
    });
    return ApnsClient.of({ send });
  }),
);

export const layer = layerClient.pipe(Layer.provide(layerTransport));

export const layerWithTransport = (transport: ApnsTransport["Service"]) =>
  layerClient.pipe(Layer.provide(Layer.succeed(ApnsTransport, transport)));
