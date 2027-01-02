import {
  createLeadSupervisionControls,
  LEAD_SUPERVISION_UNDO_MS,
  type LeadSupervisionMenuItem,
} from "@t3tools/client-runtime/state/lead-supervision-commands";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import type { MessageResolver } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "./entities";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentThreadShells, leadSupervision } from "./threads";

export const leadSupervisionControls = createLeadSupervisionControls({
  registry: appAtomRegistry,
  configValueAtom: serverEnvironment.configValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  environmentStateAtom: leadSupervision.environmentStateAtom,
  subscriptionAtom: serverEnvironment.leadSupervision,
  dispatchCommand: serverEnvironment.dispatchLeadSupervision,
  orchestrationCommand: orchestrationEnvironment.v2.dispatchCommand,
  threadShell: readThreadShell,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  uuid: randomUUID,
  creationSource: "web",
});

/** Sends one supervision entry and shows its result as a toast, with Undo while it holds. */
export function runLeadSupervisionMenuItem(item: LeadSupervisionMenuItem, m: MessageResolver) {
  return leadSupervisionControls.perform(item, {
    resolve: m,
    // Web menus nest, so a submenu is never handed over whole.
    choose: () => Promise.resolve(-1),
    notify: (notice) => {
      const id = toastManager.add({
        type: notice.tone,
        title: notice.message,
        ...(notice.description === undefined ? {} : { description: notice.description }),
        ...(notice.undo === undefined
          ? {}
          : {
              timeout: LEAD_SUPERVISION_UNDO_MS,
              actionProps: { children: m(msg("Undo")), onClick: notice.undo },
            }),
        ...(notice.onClose === undefined ? {} : { onClose: notice.onClose }),
      });
      return () => toastManager.close(id);
    },
  });
}
