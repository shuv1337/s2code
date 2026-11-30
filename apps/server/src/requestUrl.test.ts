import * as Option from "effect/Option";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { describe, expect, it } from "vite-plus/test";

import { requestUrl } from "./requestUrl.ts";

const internalHost = "127.0.0.1:3773";
const requestTarget = "/oauth/token?client=example";

const makeRequest = (
  forwardedHost: string,
  options?: {
    readonly host?: string;
    readonly peer?: string;
    readonly socketPeer?: string;
    readonly forwardedProto?: "http" | "https";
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
      "x-forwarded-proto": options?.forwardedProto ?? "https",
    }),
  });
};

const href = (request: HttpServerRequest.HttpServerRequest) =>
  Option.getOrUndefined(requestUrl(request))?.href;

describe("requestUrl", () => {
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
