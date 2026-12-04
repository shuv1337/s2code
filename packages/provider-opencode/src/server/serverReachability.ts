import * as P from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";

const NETWORK_CODE =
  /^(?:ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN|EPIPE|ETIMEDOUT|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/u;

export const openCodeServerOrigin = (serverUrl: string): string | undefined => {
  const url = URL.parse(serverUrl.trim());
  return url?.protocol === "http:" || url?.protocol === "https:" ? url.origin : undefined;
};

export class OpenCodeServerUnreachableError extends Schema.TaggedError<
  OpenCodeServerUnreachableError,
  { readonly brand: unique symbol }
>()("OpenCodeServerUnreachableError", {
  serverUrl: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const origin = openCodeServerOrigin(this.serverUrl);
    const endpoint = origin === undefined ? "" : ` at ${origin}`;
    const code = this.code !== undefined && NETWORK_CODE.test(this.code) ? ` (${this.code})` : "";
    return `Could not reach the OpenCode server${endpoint}${code}. Check that the server is running and reachable.`;
  }
}

export const isOpenCodeServerUnreachableError = Schema.is(OpenCodeServerUnreachableError);

export const httpFailureOf = (cause: unknown): HttpClientError.HttpClientError | undefined => {
  if (HttpClientError.isHttpClientError(cause)) return cause;
  if (
    P.isTagged(cause, "ClientError") &&
    P.hasProperty(cause, "cause") &&
    HttpClientError.isHttpClientError(cause.cause)
  ) {
    return cause.cause;
  }
  return undefined;
};

export function openCodeTransportFailure(serverUrl: string, cause: unknown) {
  const reason = httpFailureOf(cause)?.reason;
  if (reason?._tag !== "TransportError") return undefined;
  let error = reason.cause;
  for (let depth = 0; depth < 8 && typeof error === "object" && error !== null; depth++) {
    if (
      P.hasProperty(error, "code") &&
      typeof error.code === "string" &&
      NETWORK_CODE.test(error.code)
    ) {
      return new OpenCodeServerUnreachableError({
        serverUrl: openCodeServerOrigin(serverUrl) ?? "",
        code: error.code,
        cause,
      });
    }
    error = P.hasProperty(error, "cause") ? error.cause : undefined;
  }
  return new OpenCodeServerUnreachableError({
    serverUrl: openCodeServerOrigin(serverUrl) ?? "",
    cause,
  });
}
