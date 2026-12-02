import type { Notification, NotificationBehavior } from "expo-notifications";

import {
  extractAgentNotificationTarget,
  sameNotificationThread,
  type AgentNotificationThread,
} from "./notificationPayload";

const SHOW: NotificationBehavior = {
  shouldShowBanner: true,
  shouldShowList: true,
  shouldPlaySound: true,
  shouldSetBadge: false,
};

const SUPPRESS: NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

export function foregroundNotificationBehavior(
  notification: Notification,
  threadsOnScreen: Iterable<AgentNotificationThread>,
): NotificationBehavior {
  const target = extractAgentNotificationTarget({ notification });
  if (target) {
    for (const thread of threadsOnScreen) {
      if (sameNotificationThread(target, thread)) return SUPPRESS;
    }
  }
  return target?.transport === "direct" ? { ...SHOW, shouldSetBadge: true } : SHOW;
}
