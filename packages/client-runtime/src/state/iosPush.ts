import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

const timeoutMs = 10_000;
const requestInit = { redirect: "error" } satisfies RequestInit;

/** @public */
export const registerIosPushDevice = (installationId: string, payload: IosPushRegistration) =>
  executeConnectedEnvironmentHttpRequest({
    group: "iosPush",
    method: "PUT",
    url: (urls) => urls.register({ params: { installationId } }),
    timeoutMs,
    requestInit,
    request: ({ client, headers }) =>
      client.register({ params: { installationId }, headers, payload }),
  });

/** @public */
export const removeIosPushDevice = (installationId: string) =>
  executeConnectedEnvironmentHttpRequest({
    group: "iosPush",
    method: "DELETE",
    url: (urls) => urls.remove({ params: { installationId } }),
    timeoutMs,
    requestInit,
    request: ({ client, headers }) => client.remove({ params: { installationId }, headers }),
  });
