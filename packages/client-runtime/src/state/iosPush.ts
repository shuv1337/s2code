import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import type { PreparedConnection, PreparedHttpAuthorization } from "../connection/model.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  executeConnectedEnvironmentHttpRequest,
} from "./environmentHttpAuth.ts";

const timeoutMs = 10_000;
const requestInit = { redirect: "error" } satisfies RequestInit;

/** @public */
export const registerIosPushDevice = (
  installationId: string,
  payload: IosPushRegistration,
  canDispatch: () => boolean = () => true,
  prepareDispatch?: (authorization: PreparedHttpAuthorization | null) => Promise<boolean>,
) =>
  executeConnectedEnvironmentHttpRequest<"iosPush", number, unknown, never>({
    group: "iosPush",
    method: "PUT",
    url: (urls) => urls.register({ params: { installationId } }),
    timeoutMs,
    requestInit,
    isUnauthorizedResponse: (status) => status === 401,
    request: ({ client, headers, authorization }) =>
      (prepareDispatch
        ? Effect.promise(() => prepareDispatch(authorization))
        : Effect.succeed(true)
      ).pipe(
        Effect.flatMap((prepared) =>
          prepared && canDispatch()
            ? client
                .register({
                  params: { installationId },
                  headers,
                  payload,
                  responseMode: "response-only",
                })
                .pipe(Effect.map((response) => response.status))
            : Effect.succeed(0),
        ),
      ),
  });

const removalRequest = (
  installationId: string,
  canDispatch: (authorization: PreparedHttpAuthorization | null) => boolean,
): Parameters<
  typeof executeConnectedEnvironmentHttpRequest<"iosPush", number, unknown, never>
>[0] => ({
  group: "iosPush",
  method: "DELETE",
  url: (urls) => urls.remove({ params: { installationId } }),
  timeoutMs,
  requestInit,
  isUnauthorizedResponse: (status) => status === 401,
  request: ({ client, headers, authorization }) =>
    Effect.suspend(() =>
      canDispatch(authorization)
        ? client
            .remove({ params: { installationId }, headers, responseMode: "response-only" })
            .pipe(Effect.map((response) => response.status))
        : Effect.succeed(0),
    ),
});

/** @public */
export const removeIosPushDevice = (
  installationId: string,
  canDispatch: (authorization: PreparedHttpAuthorization | null) => boolean = () => true,
) => executeConnectedEnvironmentHttpRequest(removalRequest(installationId, canDispatch));

/** Removes a registration with the outgoing host authorization without minting a new token. */
export const removePreparedIosPushDevice = Effect.fn("iosPush.removePreparedIosPushDevice")(
  function* (
    installationId: string,
    prepared: PreparedConnection,
    canDispatch: (authorization: PreparedHttpAuthorization | null) => boolean,
  ) {
    return yield* executeAuthenticatedEnvironmentHttpRequest({
      ...removalRequest(installationId, canDispatch),
      prepared,
      usePreparedAuthorization: true,
      signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
      remoteAuthorization: yield* Effect.serviceOption(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
      ),
    });
  },
);
