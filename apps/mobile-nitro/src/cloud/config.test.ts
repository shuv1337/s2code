import { assert, it } from "@effect/vitest";

import { resolveS2ConnectConfig } from "./config.ts";

const clerkKey = (host: string) => `pk_live_${btoa(`${host}$`)}`;
const EMPTY = { clerkPublishableKey: "", jwtTemplate: "", relayUrl: "" };
const FORK = {
  MOBILE_RELAY_URL: "https://relay.s2.example",
  EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: clerkKey("clerk.s2.example"),
  EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "relay",
};

it("resolves fork env values over app.json", () => {
  const config = resolveS2ConnectConfig(
    { ...FORK, MOBILE_RELAY_URL: " https://relay.s2.example/ " },
    {
      clerkPublishableKey: clerkKey("clerk.other.example"),
      jwtTemplate: "app-json",
      relayUrl: "https://relay.other.example",
    },
  );
  assert.deepStrictEqual(config, {
    clerkPublishableKey: clerkKey("clerk.s2.example"),
    jwtTemplate: "relay",
    relayUrl: "https://relay.s2.example",
  });
});

it("falls back to app.json and stays off when empty or partial", () => {
  assert.deepStrictEqual(resolveS2ConnectConfig({}, EMPTY), EMPTY);
  assert.deepStrictEqual(
    resolveS2ConnectConfig(
      { MOBILE_RELAY_URL: "  " },
      {
        clerkPublishableKey: clerkKey("clerk.s2.example"),
        jwtTemplate: "relay",
        relayUrl: "https://relay.s2.example",
      },
    ).relayUrl,
    "https://relay.s2.example",
  );
  assert.deepStrictEqual(
    resolveS2ConnectConfig({ ...FORK, EXPO_PUBLIC_CLERK_JWT_TEMPLATE: undefined }, EMPTY),
    EMPTY,
  );
});

it("rejects upstream and malformed hosted values", () => {
  for (const relayUrl of [
    "https://t3coderelay.com",
    "https://relay.t3.codes",
    "http://relay.s2.example",
    "https://relay.s2.example/path",
  ]) {
    assert.deepStrictEqual(
      resolveS2ConnectConfig({ ...FORK, MOBILE_RELAY_URL: relayUrl }, EMPTY),
      EMPTY,
    );
  }
  for (const key of [clerkKey("clerk.t3.codes"), "sk_live_secret", "pk_live_not-base64!"]) {
    assert.deepStrictEqual(
      resolveS2ConnectConfig({ ...FORK, EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: key }, EMPTY),
      EMPTY,
    );
  }
});
