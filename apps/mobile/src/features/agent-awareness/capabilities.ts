import Constants from "expo-constants";
import { Platform } from "react-native";
import { supportsAndroidAgentNotifications } from "./androidNotifications";

export function supportsAgentAwarenessPush() {
  if (Constants.expoConfig?.extra?.pushEnabled === false) {
    return false;
  }
  return Platform.OS === "android"
    ? supportsAndroidAgentNotifications()
    : Platform.OS === "ios" && Constants.expoConfig?.extra?.iosPersonalTeamBuild !== true;
}

export function supportsIosLiveActivityPush() {
  return (
    Platform.OS === "ios" &&
    supportsAgentAwarenessPush() &&
    Constants.expoConfig?.extra?.widgetPushEnabled !== false
  );
}
