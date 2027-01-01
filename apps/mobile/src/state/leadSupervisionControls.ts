import {
  createLeadSupervisionControls,
  type LeadSupervisionSurface,
} from "@t3tools/client-runtime/state/lead-supervision-commands";
import { msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import type { MessageResolver } from "../i18n/messages";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { readThreadShell } from "./entities";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { leadSupervision } from "./threads";

export const leadSupervisionControls = createLeadSupervisionControls({
  registry: appAtomRegistry,
  configValueAtom: serverEnvironment.configValueAtom,
  // The real phase: the shown one reads connected while the app returns.
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  environmentStateAtom: leadSupervision.environmentStateAtom,
  subscriptionAtom: serverEnvironment.leadSupervision,
  dispatchCommand: serverEnvironment.dispatchLeadSupervision,
  orchestrationCommand: orchestrationEnvironment.v2.dispatchCommand,
  threadShell: readThreadShell,
  uuid: uuidv4,
  creationSource: "mobile",
});

/**
 * Supervision entries open from any screen, so picks and results are dialogs: no toast slot
 * spans them all. A dialog cannot be taken down, so an expired Undo answers when it is pressed.
 */
export function leadSupervisionSurface(m: MessageResolver): LeadSupervisionSurface {
  return {
    resolve: m,
    // Cancelling settles nothing: the pick is never made.
    choose: (title, options) =>
      new Promise((resolve) => {
        void Dialog.choose(
          title,
          options.map((text, index) => ({ text, onPress: () => resolve(index) })),
        );
      }),
    notify: (notice) => {
      const { undo, onClose } = notice;
      Dialog.alert(
        notice.message,
        notice.description,
        undo === undefined
          ? undefined
          : [
              { text: m(msg("Undo")), onPress: undo },
              { text: m(msg("Done")), style: "cancel", onPress: onClose },
            ],
        undo === undefined ? undefined : { cancelable: true, onDismiss: onClose },
      );
      return () => {};
    },
  };
}
