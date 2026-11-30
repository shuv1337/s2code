import { requireOptionalNativeModule } from "expo";
import * as Application from "expo-application";

interface IosPushIdentity {
  readonly bundleId: string;
  readonly apsEnvironment: "sandbox" | "production";
}

interface IosPushIdentityConfig {
  readonly hasEmbeddedProfile: boolean;
  readonly apsEnvironment?: unknown;
}

function isApsEnvironment(value: unknown): value is "development" | "production" {
  return value === "development" || value === "production";
}

export async function resolveIosPushIdentity(): Promise<IosPushIdentity | undefined> {
  const bundleId = Application.applicationId?.trim();
  if (!bundleId || bundleId.toLowerCase().startsWith("com.t3tools.")) return undefined;

  try {
    const native = requireOptionalNativeModule<{
      readIosPushIdentityConfig?(): IosPushIdentityConfig | null;
    }>("T3NativeControls");
    const config = native?.readIosPushIdentityConfig?.();
    const marker = config?.apsEnvironment;

    let environment: unknown = await Application.getIosPushNotificationServiceEnvironmentAsync?.();
    // Expo also returns null for a present profile without a readable APS entitlement.
    // Profileless iOS installs are App Store or TestFlight builds, which always use production APNs.
    if (environment == null || environment === "") {
      if (config?.hasEmbeddedProfile !== false || marker !== "production") return undefined;
      environment = "production";
    }
    if (!isApsEnvironment(environment) || (marker !== undefined && marker !== environment)) {
      return undefined;
    }
    return { bundleId, apsEnvironment: environment === "development" ? "sandbox" : "production" };
  } catch {
    return undefined;
  }
}
