import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { isLoopbackIpAddress, isLoopbackRequestPeer } from "./auth/utils.ts";

const authorityPattern = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::[0-9]+)?$/i;
const hostnameLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parseAuthority(
  header: string,
): { readonly authority: string; readonly hostname: string } | undefined {
  if (/\p{Cc}/u.test(header)) return undefined;
  const authority = header.replace(/^[ \t]+|[ \t]+$/g, "");
  const hostname = authorityPattern.exec(authority)?.[1];
  if (!hostname) return undefined;
  const parsed = URL.parse(`http://${authority}`);
  if (!parsed || parsed.port === "0") return undefined;
  if (hostname.startsWith("[")) return { authority, hostname: parsed.hostname };

  const dnsName = hostname.replace(/\.$/, "");
  if (
    dnsName.length > 253 ||
    !dnsName.split(".").every((label) => hostnameLabelPattern.test(label))
  ) {
    return undefined;
  }
  // The URL parser also accepts shortened and non-decimal IPv4 addresses.
  return parsed.hostname === hostname.toLowerCase()
    ? { authority, hostname: parsed.hostname }
    : undefined;
}

function isLoopbackHostHeader(header: string | undefined): boolean {
  if (header === undefined) return false;
  const parsed = parseAuthority(header);
  if (!parsed) return false;
  const host = parsed.hostname.startsWith("[") ? parsed.hostname.slice(1, -1) : parsed.hostname;
  return host === "localhost" || isLoopbackIpAddress(host);
}

/**
 * Reconstructs the public URL behind a TLS terminator. Honor a single-value
 * `X-Forwarded-Host` only when both the transport peer and incoming `Host` are
 * loopback, so host-preserving loopback proxies (Vite, cloudflared, Tailscale)
 * keep their real `Host` and cannot have it overridden by a forwarded header.
 */
export function requestUrl(request: HttpServerRequest.HttpServerRequest) {
  const forwardedHttps =
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https";
  const header = request.headers["x-forwarded-host"];
  const host =
    header !== undefined &&
    isLoopbackRequestPeer(request) &&
    isLoopbackHostHeader(request.headers.host)
      ? parseAuthority(header)?.authority
      : undefined;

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
