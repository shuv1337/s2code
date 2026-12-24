import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  registerIosPushDevice,
  removeIosPushDevice,
  removePreparedIosPushDevice,
} from "./iosPush.ts";

const registration: IosPushRegistration = {
  token: "aa".repeat(32),
  topic: "dev.s2code.mobile",
  apsEnvironment: "sandbox",
  triggers: { approval: true, input: false, completion: true, failure: false },
  preview: "generic",
};

it.effect(
  "registers and removes an installation on the connected environment with its own credential",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("push-env");
      const target = new BearerConnectionTarget({
        environmentId,
        label: "Push",
        connectionId: "push",
      });
      const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some({
          environmentId,
          target,
          label: target.label,
          httpBaseUrl: "https://environment.example:8787",
          socketUrl: "wss://environment.example:8787/ws",
          httpAuthorization: { _tag: "Bearer", token: "test-bearer" },
        }),
      );
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      });
      const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
      const requests: Request[] = [];
      const http = layerRemoteHttpClient(async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(null, { status: 204 });
      });
      const statuses = yield* Effect.all([
        registerIosPushDevice("install_1", registration),
        removeIosPushDevice("install_1"),
      ]).pipe(
        Effect.provide(
          Layer.merge(
            http,
            Layer.mock(EnvironmentSupervisor)({ target, state, session, prepared }),
          ),
        ),
      );
      expect(statuses).toEqual([204, 204]);
      expect(
        requests.map((request) => [
          request.method,
          request.url,
          request.headers.get("authorization"),
          request.redirect,
        ]),
      ).toEqual([
        [
          "PUT",
          "https://environment.example:8787/api/mobile/ios-push/v1/devices/install_1",
          "Bearer test-bearer",
          "error",
        ],
        [
          "DELETE",
          "https://environment.example:8787/api/mobile/ios-push/v1/devices/install_1",
          "Bearer test-bearer",
          "error",
        ],
      ]);
      expect(yield* Effect.promise(() => requests[0]!.json())).toEqual(registration);
    }),
);

it.effect(
  "drops a signed PUT after opt-out and tears down with the outgoing prepared DPoP session",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("push-env");
      const target = new RelayConnectionTarget({ environmentId, label: "Outgoing host" });
      const outgoing = {
        environmentId,
        target,
        label: target.label,
        httpBaseUrl: "https://outgoing.example",
        socketUrl: "wss://outgoing.example/ws",
        httpAuthorization: {
          _tag: "Dpop",
          accessToken: "old-token",
          expiresAtEpochMs: 1000,
          relayAccountId: "outgoing",
        },
      } satisfies PreparedConnection;
      const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some(outgoing),
      );
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>(
        AVAILABLE_CONNECTION_STATE,
      );
      const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
      const signing = yield* Deferred.make<void>();
      const signed = yield* Deferred.make<void>();
      const requests: Request[] = [];
      let enabled = true;
      const layer = Layer.mergeAll(
        layerRemoteHttpClient(async (input, init) => {
          requests.push(new Request(input, init));
          return new Response(null, { status: 204 });
        }),
        Layer.mock(EnvironmentSupervisor)({ target, state, session, prepared }),
        Layer.mock(RemoteEnvironmentAuthorization)({
          authorizeDpopHttp: () => Effect.succeed(outgoing),
          readCachedDpopHttp: (_, auth) =>
            Effect.succeed({ ...auth, accessToken: "cached-outgoing" }),
        }),
        Layer.mock(ManagedRelayDpopSigner)({
          createProof: ({ method }) =>
            method === "PUT"
              ? Deferred.succeed(signing, undefined).pipe(
                  Effect.andThen(Deferred.await(signed)),
                  Effect.as("proof"),
                )
              : Effect.succeed("proof"),
        }),
      );
      yield* Effect.gen(function* () {
        const putting = yield* registerIosPushDevice("install_1", registration, () => enabled).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(signing);
        enabled = false;
        yield* SubscriptionRef.set(prepared, Option.none());
        expect(yield* removePreparedIosPushDevice("install_1", outgoing, () => true)).toBe(204);
        yield* Deferred.succeed(signed, undefined);
        yield* Fiber.join(putting);
      }).pipe(Effect.provide(layer));
      expect(
        requests.map((request) => [
          request.method,
          request.url,
          request.headers.get("authorization"),
        ]),
      ).toEqual([
        [
          "DELETE",
          "https://outgoing.example/api/mobile/ios-push/v1/devices/install_1",
          "DPoP cached-outgoing",
        ],
      ]);
    }),
);
