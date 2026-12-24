import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  extractAgentNotificationTarget,
  type AgentNotificationTarget,
} from "./notificationPayload";

interface DismissAgentNotifications {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly transport?: AgentNotificationTarget["transport"];
}

export async function reconcileDeliveredAgentNotifications(
  api: Pick<
    typeof Notifications,
    "getPresentedNotificationsAsync" | "dismissNotificationAsync" | "setBadgeCountAsync"
  >,
  dismiss?: DismissAgentNotifications,
): Promise<void> {
  const delivered = await api.getPresentedNotificationsAsync();
  const ids = delivered.flatMap((notification) => {
    const target = extractAgentNotificationTarget({ notification });
    return target &&
      dismiss &&
      (dismiss.environmentId === undefined || dismiss.environmentId === target.environmentId) &&
      (dismiss.threadId === undefined || dismiss.threadId === target.threadId) &&
      (dismiss.transport === undefined || dismiss.transport === target.transport)
      ? [notification.request.identifier]
      : [];
  });
  await Promise.all(ids.map((id) => api.dismissNotificationAsync(id)));
  const remaining = ids.length ? await api.getPresentedNotificationsAsync() : delivered;
  if (
    !remaining.some(
      (notification) => extractAgentNotificationTarget({ notification })?.transport === "direct",
    )
  ) {
    await api.setBadgeCountAsync(0);
  }
}

let reconciliation = Promise.resolve();

export function reconcileIosAgentNotifications(dismiss?: DismissAgentNotifications): void {
  if (Platform.OS !== "ios") return;
  reconciliation = reconciliation
    .then(() => reconcileDeliveredAgentNotifications(Notifications, dismiss))
    .catch(() => {});
}

export function refreshIosAgentBadge(): void {
  if (Platform.OS !== "ios") return;
  void Notifications.getPermissionsAsync()
    .then((permission) => reconcileIosAgentNotifications(permission.granted ? undefined : {}))
    .catch(() => {});
}
