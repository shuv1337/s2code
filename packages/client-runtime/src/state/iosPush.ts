import { IosPushRegistrationResponse, type IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

const timeoutMs = 10_000;
const requestInit = { redirect: "error" } satisfies RequestInit;
const decodeRegistrationResponse = Schema.decodeUnknownEffect(IosPushRegistrationResponse);

type RegistrationResult = {
  readonly status: number;
  readonly sessionExpiresAt?: string;
};

/** @public */
export const registerIosPushDevice = (installationId: string, payload: IosPushRegistration) =>
  executeConnectedEnvironmentHttpRequest<"iosPush", RegistrationResult, unknown, never>({
    group: "iosPush",
    method: "PUT",
    url: (urls) => urls.register({ params: { installationId } }),
    timeoutMs,
    requestInit,
    isUnauthorizedResponse: ({ status }) => status === 401,
    request: ({ client, headers }) =>
      client
        .register({ params: { installationId }, headers, payload, responseMode: "response-only" })
        .pipe(
          Effect.flatMap((response) =>
            response.status === 200
              ? response.json.pipe(
                  Effect.flatMap(decodeRegistrationResponse),
                  Effect.map(({ sessionExpiresAt }) => ({
                    status: response.status,
                    sessionExpiresAt,
                  })),
                )
              : Effect.succeed({ status: response.status }),
          ),
        ),
  });

/** @public */
export const removeIosPushDevice = (installationId: string, usePreparedAuthorization = false) =>
  executeConnectedEnvironmentHttpRequest<"iosPush", number, unknown, never>({
    group: "iosPush",
    method: "DELETE",
    url: (urls) => urls.remove({ params: { installationId } }),
    timeoutMs,
    requestInit,
    usePreparedAuthorization,
    isUnauthorizedResponse: (status) => status === 401,
    request: ({ client, headers }) =>
      client
        .remove({ params: { installationId }, headers, responseMode: "response-only" })
        .pipe(Effect.map((response) => response.status)),
  });
