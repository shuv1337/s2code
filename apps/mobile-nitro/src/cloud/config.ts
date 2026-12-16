import { forkClerkPublishableKey, forkHostedOrigin } from "@t3tools/shared/hostedConfig";

import appConfig from "../../app.json";

export interface S2ConnectConfig {
  readonly clerkPublishableKey: string;
  readonly jwtTemplate: string;
  readonly relayUrl: string;
}

export interface S2ConnectBuildEnv {
  readonly MOBILE_RELAY_URL?: string | undefined;
  readonly EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY?: string | undefined;
  readonly EXPO_PUBLIC_CLERK_JWT_TEMPLATE?: string | undefined;
}

const pick = (fromEnv: string | undefined, fromAppJson: string) =>
  fromEnv?.trim() || fromAppJson.trim();

/**
 * Public build env wins over app.json `s2Connect`. Upstream hosts and malformed values resolve to
 * "", which leaves S2 Connect off rather than pointing a fork build at upstream accounts.
 */
export function resolveS2ConnectConfig(
  env: S2ConnectBuildEnv,
  fallback: S2ConnectConfig = appConfig.s2Connect,
): S2ConnectConfig {
  return {
    clerkPublishableKey:
      forkClerkPublishableKey(
        pick(env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY, fallback.clerkPublishableKey),
      ) ?? "",
    jwtTemplate: pick(env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE, fallback.jwtTemplate),
    relayUrl: forkHostedOrigin(pick(env.MOBILE_RELAY_URL, fallback.relayUrl)) ?? "",
  };
}

// Defined by bundler/s2ConnectEnv.ts, which validates at build time so Hermes never needs `atob`.
declare const __S2_CONNECT_CONFIG__: S2ConnectConfig | undefined;

const s2Connect: S2ConnectConfig =
  typeof __S2_CONNECT_CONFIG__ === "undefined" ? resolveS2ConnectConfig({}) : __S2_CONNECT_CONFIG__;

export const CLERK_PUBLISHABLE_KEY = s2Connect.clerkPublishableKey;
export const CLERK_RELAY_JWT_TEMPLATE = s2Connect.jwtTemplate;
export const RELAY_URL = s2Connect.relayUrl;
