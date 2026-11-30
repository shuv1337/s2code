import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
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
      const http = layerRemoteHttpClient(async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(null, { status: 204 });
      });
      yield* registerIosPushDevice("install_1", registration).pipe(
        Effect.andThen(removeIosPushDevice("install_1")),
        Effect.provide(
          Layer.merge(
            http,
            Layer.mock(EnvironmentSupervisor)({ target, state, session, prepared }),
          ),
        ),
      );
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
