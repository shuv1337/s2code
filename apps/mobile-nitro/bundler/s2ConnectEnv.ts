import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";
import { resolveS2ConnectConfig } from "../src/cloud/config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/** Bakes the validated public S2 Connect config (env, then app.json `s2Connect`) into the bundle. */
export default function s2ConnectEnv() {
  const env = loadRepoEnv();
  const config = resolveS2ConnectConfig(env);
  const requested = [
    env.MOBILE_RELAY_URL,
    env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY,
    env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE,
  ].some((value) => value?.trim());
  if (requested && config.relayUrl === "") {
    console.warn(
      "[s2-connect-env] S2 Connect stays off: it needs a fork-hosted MOBILE_RELAY_URL, a fork EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY and EXPO_PUBLIC_CLERK_JWT_TEMPLATE.",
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
