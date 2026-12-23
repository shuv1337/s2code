import {
  clerkFrontendApiHostnameFromPublishableKey,
  relayClerkTokenOptions,
} from "@t3tools/shared/relayAuth";
import { makeConsent, type RelayClientTracingConfig } from "@t3tools/shared/relayTracing";
import type { TelemetryTier } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { forkHostedOrigin, forkClerkPublishableKey } from "@t3tools/shared/hostedConfig";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("T3CODE_CLERK_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

function resolveConnectConfig() {
  const clerkPublishableKey = trimNonEmpty(
    import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined,
  );
  const clerkJwtTemplate = trimNonEmpty(
    import.meta.env.VITE_CLERK_JWT_TEMPLATE as string | undefined,
  );
  const relayUrl = trimNonEmpty(import.meta.env.VITE_T3CODE_RELAY_URL as string | undefined);

  // Keep each deployment's Clerk identity and relay together, even with a partial override.
  if (!clerkPublishableKey && !clerkJwtTemplate && !relayUrl && typeof window !== "undefined") {
    const bundled = window.desktopBridge?.connectConfig;
    if (bundled) return bundled;
  }
  return { clerkPublishableKey, clerkJwtTemplate, relayUrl };
}

export function resolveCloudPublicConfig(): CloudPublicConfig {
  const { clerkPublishableKey, clerkJwtTemplate, relayUrl } = resolveConnectConfig();
  return {
    clerkPublishableKey: forkClerkPublishableKey(clerkPublishableKey),
    clerkJwtTemplate: trimNonEmpty(clerkJwtTemplate ?? undefined),
    relayUrl: forkHostedOrigin(relayUrl ?? ""),
  };
}

// This device's telemetry choice. Unknown until it loads, and nothing is sent until then.
let clientTelemetryTier: TelemetryTier | null = null;

/** Relay traces need this device's choice and the permission of its server or desktop shell. */
export const relayTracingConsent = makeConsent(
  () =>
    clientTelemetryTier !== null &&
    clientTelemetryTier !== "off" &&
    relayTelemetryEnabled() === true,
);

export function setClientTelemetryTier(tier: TelemetryTier | null): void {
  clientTelemetryTier = tier;
  relayTracingConsent.update();
}

export const getClientTelemetryTier = () => clientTelemetryTier;

// The settings store imports the connection modules, so it registers its reader here instead.
let readClientLabs: () => ReadonlyArray<string> = () => [];
export function setClientLabsReader(read: () => ReadonlyArray<string>): void {
  readClientLabs = read;
}
/** Names of the Labs toggles that are on in this browser, sent to hosts at Full only. */
export const getClientLabs = () => (clientTelemetryTier === "full" ? readClientLabs() : []);

/** S2Code never exports relay client spans. */
export function relayTelemetryEnabled(): boolean | null {
  return false;
}

export function resolveRelayTracingConfig(): RelayClientTracingConfig | null {
  return null;
}

export function hasConfiguredCloudBuild(): boolean {
  const config = resolveCloudPublicConfig();
  return Boolean(config.clerkPublishableKey && config.clerkJwtTemplate && config.relayUrl);
}

export function hasCloudPublicConfig(config = resolveCloudPublicConfig()): boolean {
  if (!config.clerkPublishableKey || !config.clerkJwtTemplate || !config.relayUrl) {
    return false;
  }

  // Electron has its own auth runtime; development keys also support private browser origins.
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !config.clerkPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }

  try {
    // Custom Frontend API hosts use clerk.<production domain>.
    const domain = clerkFrontendApiHostnameFromPublishableKey(config.clerkPublishableKey).replace(
      /^clerk\./u,
      "",
    );
    const { hostname, protocol, port } = window.location;
    return (
      protocol === "https:" &&
      port === "" &&
      (hostname === domain || hostname.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

export function resolveRelayClerkTokenOptions() {
  const { clerkJwtTemplate } = resolveCloudPublicConfig();
  if (!clerkJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(clerkJwtTemplate);
}
