import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";
import { EnvironmentId } from "@t3tools/contracts";

import type { Preferences } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush, supportsIosLiveActivityPush } from "./capabilities";
import { relayAlertExclusionExpiry } from "./directIosPushRegistration";

export function scopeRelayIosAlertRouting(
  request: RelayDeviceRegistrationRequest,
  relayEnvironments: ReadonlySet<EnvironmentId>,
): RelayDeviceRegistrationRequest {
  const { iosAlertRouting, ...preferences } = request.preferences;
  if (!iosAlertRouting) return request;
  const excludedUntilByEnvironmentId = Object.fromEntries(
    Object.entries(iosAlertRouting.excludedUntilByEnvironmentId ?? {}).filter(([id]) =>
      relayEnvironments.has(EnvironmentId.make(id)),
    ),
  );
  return {
    ...request,
    preferences: Object.keys(excludedUntilByEnvironmentId).length
      ? { ...preferences, iosAlertRouting: { ...iosAlertRouting, excludedUntilByEnvironmentId } }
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
    readonly nowMs: number;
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
  const excludedUntilByEnvironmentId = Object.fromEntries(
    input.platform === "android"
      ? []
      : Object.entries(input.preferences.iosPushByEnvironment ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .flatMap(([id, preference]) => {
            const expiresAt = relayAlertExclusionExpiry(preference);
            return expiresAt && Date.parse(expiresAt) > input.nowMs ? [[id, expiresAt]] : [];
          }),
  );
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
      // An older relay keeps alerts enabled and must not honor a permanent exclusion.
      notificationsEnabled,
      ...(Object.keys(excludedUntilByEnvironmentId).length > 0
        ? {
            iosAlertRouting: {
              excludedEnvironments: [],
              excludedUntilByEnvironmentId,
              notificationsEnabled,
            },
          }
        : {}),
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
    },
  };
}
