// oxlint-disable-next-line effecttsgo/node-builtin-import -- Fetch forbids custom Host headers; node:http sends explicit Host over loopback.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import { checkRequestDpopProof, mapDpopReplayStoreError } from "./dpop.ts";

const postLoopback = (
  port: number,
  path: string,
  headers: Record<string, string>,
): Effect.Effect<{ readonly status: number; readonly body: string }> =>
  Effect.callback((resume) => {
    const req = NodeHttp.request(
      { host: "127.0.0.1", port, method: "POST", path, headers },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resume(
            Effect.succeed({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          ),
        );
      },
    );
    req.on("error", (error) => resume(Effect.die(error)));
    req.end();
    return Effect.sync(() => {
      req.destroy();
    });
  });

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new ServerSecretStore.SecretStorePersistError({
    resource: "DPoP proof",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "dpop-proof.bin",
    }),
  });

describe("mapDpopReplayStoreError", () => {
  it("reports replay conflicts as invalid credentials", () => {
    const cause = storeFailure("AlreadyExists");
    const error = mapDpopReplayStoreError(cause);

    expect(error._tag).toBe("ServerAuthInvalidCredentialError");
    if (error._tag === "ServerAuthInvalidCredentialError") {
      expect(error.cause).toBe(cause);
      expect(error.dpopFailureReason).toBe("replay");
    }
  });
});

it.live("checks the public token endpoint URL only with a valid host from a loopback peer", () =>
  Effect.gen(function* () {
    const key = makeDpopKey();
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const publicHost = "s2code-shuvdev.int.exe.xyz";
    const internalHost = "127.0.0.1:3773";
    const path = "/oauth/token";
    const headers = {
      host: internalHost,
      "x-forwarded-proto": "https",
      "x-forwarded-host": publicHost,
      dpop: key.sign({ method: "POST", url: `https://${publicHost}${path}`, token: "", iat }),
    };

    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return yield* checkRequestDpopProof({ request }).pipe(
          Effect.match({
            onSuccess: ({ thumbprint }) => HttpServerResponse.text(thumbprint),
            onFailure: (error) =>
              HttpServerResponse.text(error.dpopFailureReason ?? "", { status: 401 }),
          }),
        );
      }),
    );
    const server = yield* HttpServer.HttpServer;
    if (server.address._tag === "UnixPathAddress") {
      return yield* Effect.die("Expected TCP test server address.");
    }
    const { port } = server.address;
    const proxied = yield* postLoopback(port, path, headers);
    expect(proxied).toEqual({ status: 200, body: key.thumbprint });

    const malformed = yield* postLoopback(port, path, {
      ...headers,
      "x-forwarded-host": `${publicHost}/`,
    });
    expect(malformed).toEqual({ status: 401, body: "request_mismatch" });

    const list = yield* postLoopback(port, path, {
      ...headers,
      "x-forwarded-host": `${publicHost}, ignored.example`,
    });
    expect(list).toEqual({ status: 401, body: "request_mismatch" });

    const preservedHost = "env.t3connect.dev";
    const spoofedOverTunnel = yield* postLoopback(port, path, {
      ...headers,
      host: preservedHost,
    });
    expect(spoofedOverTunnel).toEqual({ status: 401, body: "request_mismatch" });

    const matchingPreservedHost = yield* postLoopback(port, path, {
      host: preservedHost,
      "x-forwarded-proto": "https",
      "x-forwarded-host": publicHost,
      dpop: key.sign({
        method: "POST",
        url: `https://${preservedHost}${path}`,
        token: "",
        iat,
      }),
    });
    expect(matchingPreservedHost).toEqual({ status: 200, body: key.thumbprint });

    const direct = HttpServerRequest.fromWeb(
      new Request(`http://${internalHost}${path}`, { method: "POST", headers }),
    ).modify({ remoteAddress: Option.some("192.0.2.10") });
    expect(yield* Effect.flip(checkRequestDpopProof({ request: direct }))).toMatchObject({
      dpopFailureReason: "request_mismatch",
    });
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dpop-test-" })),
        Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeHttpServer.layerTest)),
      ),
    ),
  ),
);
