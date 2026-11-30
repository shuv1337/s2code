import { it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { describe, expect } from "vite-plus/test";

import { forwardedPublicOriginLayer, getPublicRequestUrl, requestUrl } from "./requestUrl.ts";

const internalHost = "127.0.0.1:3773";
const requestTarget = "/oauth/token?client=example";
const configuredOrigin = "https://public.example:8443/";

const provideOriginEnv = (value: string | undefined) =>
  Effect.provide(
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: value === undefined ? {} : { T3CODE_FORWARDED_PUBLIC_ORIGIN: value },
      }),
    ),
  );

const makeRequest = (
  forwardedHost: string | undefined,
  options?: {
    readonly host?: string;
    readonly peer?: string;
    readonly socketPeer?: string;
    readonly forwardedProto?: string | null;
  },
) => {
  const source = new Request(`http://adapter.example${requestTarget}`);
  if (options?.socketPeer !== undefined) {
    Object.assign(source, { socket: { remoteAddress: options.socketPeer } });
  }
  return HttpServerRequest.fromWeb(source).modify({
    remoteAddress: Option.fromUndefinedOr(options?.peer),
    headers: Headers.fromInput({
      host: options?.host ?? internalHost,
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": forwardedHost,
      "x-forwarded-proto":
        options?.forwardedProto === null ? undefined : (options?.forwardedProto ?? "https"),
    }),
  });
};

const href = (request: HttpServerRequest.HttpServerRequest) =>
  Option.getOrUndefined(requestUrl(request, null))?.href;

describe("requestUrl", () => {
  it.effect.each([
    [
      "uses the configured origin for loopback proxies without a forwarded host",
      makeRequest(undefined, { peer: "::1" }),
      configuredOrigin,
      "https://public.example:8443/oauth/token?client=example",
    ],
    [
      "keeps the original host for a non-loopback peer",
      makeRequest(undefined, { peer: "192.0.2.10" }),
      configuredOrigin,
      "https://127.0.0.1:3773/oauth/token?client=example",
    ],
    [
      "keeps a non-loopback Host",
      makeRequest(undefined, { host: "direct.example", peer: "::1" }),
      configuredOrigin,
      "https://direct.example/oauth/token?client=example",
    ],
    [
      "prefers a qualifying forwarded host over the configured origin",
      makeRequest("proxy.example", { peer: "::1" }),
      configuredOrigin,
      "https://proxy.example/oauth/token?client=example",
    ],
    [
      "keeps the original host when the forwarded host is present but empty",
      makeRequest("", { peer: "::1" }),
      configuredOrigin,
      "https://127.0.0.1:3773/oauth/token?client=example",
    ],
    [
      "keeps direct loopback requests without a forwarded protocol",
      makeRequest(undefined, { peer: "::1", forwardedProto: null }),
      configuredOrigin,
      "http://127.0.0.1:3773/oauth/token?client=example",
    ],
    [
      "keeps the original host when the forwarded protocol differs",
      makeRequest(undefined, { peer: "::1", forwardedProto: "http" }),
      configuredOrigin,
      "http://127.0.0.1:3773/oauth/token?client=example",
    ],
    [
      "keeps the original host for an uppercase forwarded protocol",
      makeRequest(undefined, { peer: "::1", forwardedProto: "HTTPS" }),
      configuredOrigin,
      "http://127.0.0.1:3773/oauth/token?client=example",
    ],
    [
      "keeps the original host for multiple forwarded protocols",
      makeRequest(undefined, { peer: "::1", forwardedProto: "https,http" }),
      configuredOrigin,
      "http://127.0.0.1:3773/oauth/token?client=example",
    ],
    [
      "rejects an HTTP public origin even when the forwarded protocol matches",
      makeRequest(undefined, { peer: "::1", forwardedProto: "http" }),
      "http://public.example",
      "http://127.0.0.1:3773/oauth/token?client=example",
    ],
    ...[
      undefined,
      "",
      "public.example",
      "https:///public.example",
      "https://public.example:65536",
      "https://public.example/path",
      "https://public.example/.",
      "https://public.example?",
      "https://public.example#",
      "https://user:password@public.example",
      "https://@public.example",
    ].map(
      (value) =>
        [
          `keeps the original host with public origin ${JSON.stringify(value)}`,
          makeRequest(undefined, { peer: "::1" }),
          value,
          "https://127.0.0.1:3773/oauth/token?client=example",
        ] as const,
    ),
  ] as const)("%s", ([_name, request, value, expected]) =>
    Effect.gen(function* () {
      expect(Option.getOrUndefined(yield* getPublicRequestUrl(request))?.href).toBe(expected);
    }).pipe(Effect.provide(forwardedPublicOriginLayer), provideOriginEnv(value)),
  );

  it.effect("keeps each server's public origin when server scopes overlap", () =>
    Effect.gen(function* () {
      const request = makeRequest(undefined, { peer: "::1" });
      const url = Effect.map(
        getPublicRequestUrl(request),
        (url) => Option.getOrUndefined(url)?.href,
      );
      const scopeA = yield* Scope.fork(yield* Scope.Scope);
      const serverA = yield* Layer.buildWithScope(forwardedPublicOriginLayer, scopeA).pipe(
        provideOriginEnv(configuredOrigin),
      );
      const serverB = yield* Layer.build(forwardedPublicOriginLayer).pipe(
        provideOriginEnv("https://second.example"),
      );
      expect(yield* Effect.provide(url, serverA)).toBe(
        "https://public.example:8443/oauth/token?client=example",
      );
      expect(yield* Effect.provide(url, serverB)).toBe(
        "https://second.example/oauth/token?client=example",
      );
      yield* Scope.close(scopeA, Exit.void);
      expect(yield* Effect.provide(url, serverB)).toBe(
        "https://second.example/oauth/token?client=example",
      );
    }),
  );

  it.effect("warns once at server startup for an invalid public origin", () =>
    Effect.gen(function* () {
      const request = makeRequest(undefined, { peer: "::1" });
      const loopbackHref = "https://127.0.0.1:3773/oauth/token?client=example";
      const logs: Array<Logger.Options<unknown>> = [];
      const logger = Logger.layer([Logger.make((entry) => logs.push(entry))], {
        mergeWithExisting: false,
      });

      yield* Effect.gen(function* () {
        const server = yield* Layer.build(forwardedPublicOriginLayer);
        expect(logs.map((entry) => entry.logLevel)).toEqual(["Warn"]);
        expect(Logger.formatLogFmt.log(logs[0]!)).toContain("T3CODE_FORWARDED_PUBLIC_ORIGIN");
        const url = yield* getPublicRequestUrl(request).pipe(Effect.provide(server));
        expect(Option.getOrUndefined(url)?.href).toBe(loopbackHref);
      }).pipe(
        Effect.scoped,
        provideOriginEnv("https://public.example/path"),
        Effect.provide(logger),
      );
      expect(logs).toHaveLength(1);
    }),
  );

  it.each(["127.0.0.1", "127.12.34.56", "::1", "::ffff:127.0.0.1"])(
    "uses the forwarded origin for loopback peer %s",
    (peer) => {
      const request = makeRequest("proxy.example", { peer });
      expect(href(request)).toBe(`https://proxy.example${requestTarget}`);
    },
  );

  it.each([
    "127.0.0.1",
    "127.0.0.1:3773",
    "localhost:3773",
    "[::1]:3773",
    "[::ffff:127.0.0.1]:3773",
  ])("uses the forwarded origin when a loopback proxy rewrites Host to %s", (host) => {
    const request = makeRequest("proxy.example", { host, peer: "127.0.0.1" });
    expect(href(request)).toBe(`https://proxy.example${requestTarget}`);
  });

  it.each(["env.t3connect.dev", "box.tail1234.ts.net", "192.0.2.10:3773", "[2001:db8::1]:3773"])(
    "preserves non-loopback Host %s even over a loopback proxy connection",
    (host) => {
      const request = makeRequest("spoofed.example", { host, peer: "127.0.0.1" });
      expect(href(request)).toBe(`https://${host}${requestTarget}`);
    },
  );

  it.each([
    ["  Proxy.Example  ", "https", "https://proxy.example"],
    ["proxy.example:443", "https", "https://proxy.example"],
    ["proxy.example:80", "http", "http://proxy.example"],
    ["proxy.example:80", "https", "https://proxy.example:80"],
    ["proxy.example:8443", "https", "https://proxy.example:8443"],
    ["192.0.2.10:65535", "https", "https://192.0.2.10:65535"],
    ["[2001:0DB8::1]:443", "https", "https://[2001:db8::1]"],
    ["[::1]:8443", "https", "https://[::1]:8443"],
  ] as const)(
    "normalizes forwarded authority %s over %s",
    (forwardedHost, forwardedProto, origin) => {
      expect(href(makeRequest(forwardedHost, { peer: "::1", forwardedProto }))).toBe(
        `${origin}${requestTarget}`,
      );
    },
  );

  it("prefers the socket peer to an overridden remote address", () => {
    expect(href(makeRequest("proxy.example", { socketPeer: "::1", peer: "192.0.2.10" }))).toBe(
      `https://proxy.example${requestTarget}`,
    );
    expect(href(makeRequest("proxy.example", { socketPeer: "192.0.2.10", peer: "::1" }))).toBe(
      `https://${internalHost}${requestTarget}`,
    );
  });

  it("uses the adapter's transport peer when middleware rewrites the remote address", () => {
    const request = makeRequest("proxy.example", { peer: "::1" }).modify({
      peerAddress: Option.some("192.0.2.10"),
    });
    expect(href(request)).toBe(`https://${internalHost}${requestTarget}`);
  });

  it.each([undefined, "192.0.2.10", "::ffff:192.0.2.10", "unknown", "127.0.0.1.example"])(
    "keeps the original host for peer %s",
    (peer) => {
      const request = makeRequest("proxy.example", peer === undefined ? undefined : { peer });
      expect(href(request)).toBe(`https://${internalHost}${requestTarget}`);
    },
  );

  it.each([
    "",
    "proxy.example, ignored.example",
    " , proxy.example",
    "proxy.example,",
    "\u00a0proxy.example",
    "proxy.example\r\n",
    "pro\r\nxy.example",
    "proxy.\texample",
    "proxy.example\0",
    "proxy .example",
    "proxy.example/path",
    "proxy.example\\path",
    "proxy.example?query",
    "proxy.example#fragment",
    "user@proxy.example",
    "https://proxy.example",
    "proxy%2eexample",
    "proxy..example",
    "proxy.example:",
    "proxy.example:0",
    "proxy.example:-1",
    "proxy.example:abc",
    "proxy.example:65536",
    "127.1",
    "999.0.0.1",
    "::1",
    "[2001:::1]",
  ])("ignores a malformed forwarded host %j", (forwardedHost) => {
    expect(href(makeRequest(forwardedHost, { peer: "::1" }))).toBe(
      `https://${internalHost}${requestTarget}`,
    );
  });
});
