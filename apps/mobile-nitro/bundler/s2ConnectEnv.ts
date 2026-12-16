import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";
import { resolveS2ConnectConfig } from "../src/cloud/config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/** Bakes the validated public S2 Connect config (env, then app.json `s2Connect`) into the bundle. */
export default function s2ConnectEnv() {
  const env = loadRepoEnv();
  const config = resolveS2ConnectConfig(env);
  const rejected = [
    env.MOBILE_RELAY_URL?.trim() && config.relayUrl === "" ? "MOBILE_RELAY_URL" : null,
    env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim() && config.clerkPublishableKey === ""
      ? "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY"
      : null,
  ].filter((name) => name !== null);
  if (rejected.length > 0) {
    console.warn(
      `[s2-connect-env] Ignoring ${rejected.join(", ")}: not a fork-hosted value. S2 Connect stays off.`,
    );
  }
  return {
    name: "s2-connect-env",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: { ...options.transform?.define, __S2_CONNECT_CONFIG__: JSON.stringify(config) },
        },
      };
    },
  };
}
