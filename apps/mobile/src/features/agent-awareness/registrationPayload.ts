import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";
import { EnvironmentId } from "@t3tools/contracts";

import type { Preferences } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush, supportsIosLiveActivityPush } from "./capabilities";
import { excludesRelayAlerts } from "./directIosPushRegistration";

export function scopeRelayIosAlertRouting(
  request: RelayDeviceRegistrationRequest,
  relayEnvironments: ReadonlySet<EnvironmentId>,
): RelayDeviceRegistrationRequest {
  const { iosAlertRouting, ...preferences } = request.preferences;
  if (!iosAlertRouting) return request;
  const excludedEnvironments = iosAlertRouting.excludedEnvironments.filter((id) =>
    relayEnvironments.has(id),
  );
  return {
    ...request,
    preferences: excludedEnvironments.length
      ? { ...preferences, iosAlertRouting: { ...iosAlertRouting, excludedEnvironments } }
      : { ...preferences, notificationsEnabled: iosAlertRouting.notificationsEnabled },
  };
}

export function makeRelayDeviceRegistrationRequest(
  input: {
    readonly deviceId: string;
    readonly label: string;
    readonly appVersion?: string;
    readonly bundleId?: string;
    readonly apsEnvironment?: "sandbox" | "production";
    readonly pushToken?: string;
    readonly pushToStartToken?: string;
    readonly notificationsEnabled: boolean;
    readonly preferences: Preferences;
  } & (
    | { readonly platform?: "ios"; readonly iosMajorVersion: number }
    | {
        readonly platform: "android";
        readonly androidApiLevel: number;
        readonly notificationPermissionGranted: boolean;
      }
  ),
): RelayDeviceRegistrationRequest {
  const pushAvailable = supportsAgentAwarenessPush();
  const liveActivitiesEnabled =
    pushAvailable &&
    input.preferences.liveActivitiesEnabled !== false &&
    (input.platform === "android"
      ? input.notificationPermissionGranted && Boolean(input.pushToken)
      : supportsIosLiveActivityPush());
  const excludedEnvironments =
    input.platform === "android"
      ? []
      : Object.entries(input.preferences.iosPushByEnvironment ?? {})
          .filter(([, preference]) => excludesRelayAlerts(preference))
          .map(([id]) => id)
          .sort()
          .map((id) => EnvironmentId.make(id));
  const notificationsEnabled = pushAvailable && input.notificationsEnabled;
  return {
    deviceId: input.deviceId,
    label: input.label,
    platform: input.platform ?? "ios",
    ...(input.platform === "android"
      ? { androidApiLevel: input.androidApiLevel }
      : { iosMajorVersion: input.iosMajorVersion }),
    appVersion: input.appVersion,
    ...(input.bundleId ? { bundleId: input.bundleId } : {}),
    ...(input.apsEnvironment ? { apsEnvironment: input.apsEnvironment } : {}),
    ...(input.pushToken ? { pushToken: input.pushToken } : {}),
    ...(input.pushToStartToken ? { pushToStartToken: input.pushToStartToken } : {}),
    preferences: {
      liveActivitiesEnabled,
      notificationsEnabled: excludedEnvironments.length === 0 && notificationsEnabled,
      ...(excludedEnvironments.length > 0
        ? { iosAlertRouting: { excludedEnvironments, notificationsEnabled } }
        : {}),
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
    },
  };
}
