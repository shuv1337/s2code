import * as Cause from "effect/Cause";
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
  origin: Schema.NullOr(Schema.String),
  code: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const endpoint = this.origin === null ? "" : ` at ${this.origin}`;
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

function networkCode(error: unknown, depth = 0): string | undefined {
  if (depth >= 8 || typeof error !== "object" || error === null) return undefined;
  if (
    P.hasProperty(error, "code") &&
    typeof error.code === "string" &&
    NETWORK_CODE.test(error.code)
  ) {
    return error.code;
  }
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const code = networkCode(nested, depth + 1);
      if (code !== undefined) return code;
    }
  }
  return P.hasProperty(error, "cause") ? networkCode(error.cause, depth + 1) : undefined;
}

const STALLED_CODE =
  /^(?:ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/u;

/** Whether a connection timed out or was cut, as opposed to refused or unroutable. */
export const isStalledConnection = (cause: unknown): boolean => {
  const reason = httpFailureOf(cause)?.reason;
  if (reason?._tag === "TransportError" && Cause.isTimeoutError(reason.cause)) return true;
  const code = networkCode(cause);
  return code !== undefined && STALLED_CODE.test(code);
};

export function openCodeServerUnreachable(serverUrl: string, code?: string) {
  return new OpenCodeServerUnreachableError({
    origin: openCodeServerOrigin(serverUrl) ?? null,
    ...(code === undefined ? {} : { code }),
  });
}

export function openCodeTransportFailure(serverUrl: string, cause: unknown) {
  const reason = httpFailureOf(cause)?.reason;
  if (reason?._tag === "TransportError") {
    const code = Cause.isTimeoutError(reason.cause) ? "ETIMEDOUT" : networkCode(reason.cause);
    return openCodeServerUnreachable(serverUrl, code);
  }
  const code = networkCode(cause);
  if (code !== undefined || (cause instanceof TypeError && cause.message === "fetch failed")) {
    return openCodeServerUnreachable(serverUrl, code);
  }
  return undefined;
}
