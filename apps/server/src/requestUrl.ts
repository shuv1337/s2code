import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { isLoopbackIpAddress, isLoopbackRequestPeer } from "./auth/utils.ts";

const forwardedPublicOriginConfig = Config.schema(
  Schema.String.check(
    Schema.isPattern(/^https:\/\/(?:\[[0-9a-f:.]+\]|[^:/?#@\\\s\p{Cc}]+)(?::[0-9]+)?\/?$/iu),
  ).pipe(Schema.decodeTo(Schema.URLFromString)),
  "T3CODE_FORWARDED_PUBLIC_ORIGIN",
).pipe(
  Config.option,
  Effect.map(Option.getOrNull),
  Effect.catch(() =>
    Effect.logWarning(
      "Ignoring T3CODE_FORWARDED_PUBLIC_ORIGIN: expected an absolute HTTPS origin.",
    ).pipe(Effect.as(null)),
  ),
);

const ForwardedPublicOrigin = Context.Reference<URL | null>("t3/http/ForwardedPublicOrigin", {
  defaultValue: () => null,
});

export const forwardedPublicOriginLayer = Layer.effect(
  ForwardedPublicOrigin,
  forwardedPublicOriginConfig,
);

export const getPublicRequestUrl = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.map(ForwardedPublicOrigin, (origin) => requestUrl(request, origin));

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
 * Only replace `Host` when both it and the transport peer are loopback,
 * so host-preserving proxies keep their original authority.
 * Use `getPublicRequestUrl` when the result needs the server's configured origin.
 */
export function requestUrl(
  request: HttpServerRequest.HttpServerRequest,
  publicOrigin: URL | null = null,
) {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const forwardedHttps = forwardedProto === "https" && request.protocol !== "https";
  const header = request.headers["x-forwarded-host"];
  const configuredHost =
    publicOrigin !== null && publicOrigin.protocol === `${forwardedProto}:`
      ? publicOrigin.host
      : undefined;
  let host: string | undefined;
  if (
    (header !== undefined || configuredHost !== undefined) &&
    isLoopbackRequestPeer(request) &&
    isLoopbackHostHeader(request.headers.host)
  ) {
    host = header === undefined ? configuredHost : parseAuthority(header)?.authority;
  }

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
