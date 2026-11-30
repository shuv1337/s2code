import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { isLoopbackRequestPeer } from "./auth/utils.ts";

const authorityPattern = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::[0-9]+)?$/i;
const hostnameLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parseForwardedHost(header: string): string | undefined {
  const first = header.split(",", 1)[0] ?? "";
  if (/\p{Cc}/u.test(first)) return undefined;
  const authority = first.trim();
  const hostname = authorityPattern.exec(authority)?.[1];
  if (!hostname) return undefined;
  const parsed = URL.parse(`http://${authority}`);
  if (!parsed || parsed.port === "0") return undefined;
  if (hostname.startsWith("[")) return authority;

  const dnsName = hostname.replace(/\.$/, "");
  if (
    dnsName.length > 253 ||
    !dnsName.split(".").every((label) => hostnameLabelPattern.test(label))
  ) {
    return undefined;
  }
  // The URL parser also accepts shortened and non-decimal IPv4 addresses.
  return parsed.hostname === hostname.toLowerCase() ? authority : undefined;
}

/**
 * Reconstructs the public URL behind a TLS terminator. Only loopback proxies
 * may supply `X-Forwarded-Host`, and they must overwrite the client's header.
 */
export function requestUrl(request: HttpServerRequest.HttpServerRequest) {
  const forwardedHttps =
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https";
  const header = request.headers["x-forwarded-host"];
  const host =
    header !== undefined && isLoopbackRequestPeer(request) ? parseForwardedHost(header) : undefined;

  // Both Effect's Node adapter and fromWeb provide a relative request target for toURL.
  return HttpServerRequest.toURL(
    host === undefined && !forwardedHttps
      ? request
      : request.modify({
          ...(forwardedHttps ? { protocol: "https" } : {}),
          ...(host === undefined ? {} : { headers: Headers.set(request.headers, "host", host) }),
        }),
  );
}
