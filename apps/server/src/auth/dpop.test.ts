import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import { checkRequestDpopProof, mapDpopReplayStoreError } from "./dpop.ts";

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
    const client = yield* HttpClient.HttpClient;
    const proxied = yield* client.post(path, { headers });
    expect(proxied.status).toBe(200);
    expect(yield* proxied.text).toBe(key.thumbprint);

    const malformed = yield* client.post(path, {
      headers: { ...headers, "x-forwarded-host": `${publicHost}/` },
    });
    expect(malformed.status).toBe(401);
    expect(yield* malformed.text).toBe("request_mismatch");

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
