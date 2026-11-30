import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export const pendingIosPushUnregisterMessage = msg(
  "Alerts may still arrive until this device reconnects. To stop them now, revoke this device under Sharing & access on the host.",
);
export const revokeIosPushSessionMessage = msg(
  "Revoke the original device session in Sharing & access on the host. Pairing again does not remove it.",
);

export function iosPushSettingsFooter(
  resolve: MessageResolver,
  status: "pending-unregister" | "rejected" | null,
) {
  if (status === "pending-unregister") return resolve(pendingIosPushUnregisterMessage);
  if (status === "rejected") return resolve(revokeIosPushSessionMessage);
  return undefined;
}
