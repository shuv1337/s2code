import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { registerIosPushDevice, removeIosPushDevice } from "./iosPush.ts";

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
      const registration: IosPushRegistration = {
        token: "aa".repeat(32),
        topic: "dev.s2code.mobile",
        apsEnvironment: "sandbox",
        triggers: { approval: true, input: false, completion: true, failure: false },
        preview: "generic",
      };
      const requests: Request[] = [];
      const rejections = [400, 403, 422, 503];
      const http = layerRemoteHttpClient(async (input, init) => {
        requests.push(new Request(input, init));
        return requests.length === 1
          ? Response.json({ sessionExpiresAt: "2026-01-01T01:00:00.000Z" })
          : new Response(null, { status: rejections[requests.length - 3] ?? 204 });
      });
      const layer = Layer.merge(
        http,
        Layer.mock(EnvironmentSupervisor)({ target, state, session, prepared }),
      );
      const accepted = yield* registerIosPushDevice("install_1", registration).pipe(
        Effect.tap((response) =>
          Effect.sync(() =>
            expect(response).toEqual({ status: 200, sessionExpiresAt: "2026-01-01T01:00:00.000Z" }),
          ),
        ),
        Effect.andThen(removeIosPushDevice("install_1")),
        Effect.provide(layer),
      );
      expect(accepted).toBe(204);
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
      const rejected = yield* Effect.forEach(rejections, () =>
        registerIosPushDevice("install_1", registration),
      ).pipe(Effect.provide(layer));
      expect(rejected).toEqual(rejections.map((status) => ({ status })));
    }),
);

it.effect(
  "signs sign-out DELETE with the outgoing host credential without renewing it through Clerk",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("relay-only-host");
      const target = new RelayConnectionTarget({ environmentId, label: "Relay only" });
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      });
      const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
      const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some({
          environmentId,
          target,
          label: target.label,
          httpBaseUrl: "https://relay-host.example",
          socketUrl: "wss://relay-host.example/ws",
          httpAuthorization: {
            _tag: "Dpop",
            accessToken: "outgoing-host-token",
            expiresAtEpochMs: 10000,
          },
        }),
      );
      const requests: Request[] = [];
      const http = layerRemoteHttpClient(async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(null, { status: 204 });
      });
      const signer = Layer.mock(ManagedRelayDpopSigner)({
        createProof: ({ method, url, accessToken }) =>
          Effect.sync(() => {
            expect({ method, url, accessToken }).toEqual({
              method: "DELETE",
              url: "https://relay-host.example/api/mobile/ios-push/v1/devices/install_1",
              accessToken: "outgoing-host-token",
            });
            return "delete-proof";
          }),
      });
      const status = yield* removeIosPushDevice("install_1", true).pipe(
        Effect.provide(
          Layer.mergeAll(
            http,
            signer,
            Layer.mock(EnvironmentSupervisor)({ target, state, session, prepared }),
          ),
        ),
      );
      expect(status).toBe(204);
      expect(requests[0]?.headers.get("authorization")).toBe("DPoP outgoing-host-token");
      expect(requests[0]?.headers.get("dpop")).toBe("delete-proof");
    }),
);
