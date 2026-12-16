import { assert, it } from "@effect/vitest";

import { resolveS2ConnectConfig } from "./config.ts";

const clerkKey = (host: string) => `pk_live_${btoa(`${host}$`)}`;
const EMPTY = { clerkPublishableKey: "", jwtTemplate: "", relayUrl: "" };

it("resolves fork env values over app.json", () => {
  const config = resolveS2ConnectConfig(
    {
      MOBILE_RELAY_URL: " https://relay.s2.example/ ",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: clerkKey("clerk.s2.example"),
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "relay",
    },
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

it("falls back to app.json and stays off when both are empty", () => {
  assert.deepStrictEqual(resolveS2ConnectConfig({}, EMPTY), EMPTY);
  assert.deepStrictEqual(
    resolveS2ConnectConfig(
      { MOBILE_RELAY_URL: "  " },
      { ...EMPTY, relayUrl: "https://relay.s2.example" },
    ),
    { ...EMPTY, relayUrl: "https://relay.s2.example" },
  );
});

it("rejects upstream and malformed hosted values", () => {
  for (const relayUrl of [
    "https://t3coderelay.com",
    "https://relay.t3.codes",
    "http://relay.s2.example",
    "https://relay.s2.example/path",
  ]) {
    assert.strictEqual(resolveS2ConnectConfig({ MOBILE_RELAY_URL: relayUrl }, EMPTY).relayUrl, "");
  }
  for (const key of [clerkKey("clerk.t3.codes"), "sk_live_secret", "pk_live_not-base64!"]) {
    assert.strictEqual(
      resolveS2ConnectConfig({ EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: key }, EMPTY).clerkPublishableKey,
      "",
    );
  }
});
