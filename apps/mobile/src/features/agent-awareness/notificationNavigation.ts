import * as Notifications from "expo-notifications";
import { AppState } from "react-native";

import { setAndroidThreadOnScreen } from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import { refreshIosAgentBadge, reconcileIosAgentNotifications } from "./notificationBadge";
import {
  routeAgentNotificationResponseOnce,
  threadDeepLinkOnScreen,
  type AgentNotificationTarget,
  type AgentNotificationThread,
} from "./notificationPayload";
import {
  consumeAgentNotificationResponse,
  consumeLastAgentNotificationResponse,
} from "./notificationResponseConsumer";

const visibleThreads = new Set<AgentNotificationThread>();

/** Keep the native Android service's URL-based suppression in sync with navigation. */
export function setAgentNotificationPathname(pathname: string): void {
  setAndroidThreadOnScreen(threadDeepLinkOnScreen(pathname));
}

export function showAgentNotificationThread(thread: AgentNotificationThread): () => void {
  visibleThreads.add(thread);
  reconcileIosAgentNotifications(thread);
  return () => {
    visibleThreads.delete(thread);
  };
}

/**
 * App-lifetime notification routing: foreground presentation suppresses the
 * thread already on screen, and taps (including the cold-start tap) open the
 * notification's deep link through `navigate`.
 */
export function installAgentNotificationNavigation(
  navigate: (target: AgentNotificationTarget) => void,
): () => void {
  const handledResponseIds = new Set<string>();
  Notifications.setNotificationHandler({
    handleNotification: (notification) =>
      Promise.resolve(foregroundNotificationBehavior(notification, visibleThreads)),
  });

  const handleResponse = (response: Notifications.NotificationResponse): void => {
    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
  };
  const responseHandlers = {
    clearLastResponse: () => Notifications.clearLastNotificationResponseAsync(),
    handleResponse,
  };
  const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
    void consumeAgentNotificationResponse({ ...responseHandlers, response });
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    for (const thread of visibleThreads) reconcileIosAgentNotifications(thread);
    refreshIosAgentBadge();
  });
  refreshIosAgentBadge();
  void consumeLastAgentNotificationResponse({
    getLastResponse: () => Notifications.getLastNotificationResponseAsync(),
    ...responseHandlers,
  });

  return () => {
    subscription.remove();
    appState.remove();
    Notifications.setNotificationHandler(null);
  };
}
