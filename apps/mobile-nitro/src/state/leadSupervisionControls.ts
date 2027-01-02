import {
  createLeadSupervisionControls,
  LEAD_SUPERVISION_UNDO_MS,
  type LeadSupervisionSurface,
} from "@t3tools/client-runtime/state/lead-supervision-commands";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import { alert, chooseOption, showToast } from "../ui/uikit.ts";
import { environmentPresentations } from "./environments.ts";
import { orchestrationEnvironment } from "./orchestration.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadShells, leadSupervision } from "./threads.ts";

export const leadSupervisionControls = createLeadSupervisionControls({
  registry: appAtomRegistry,
  configValueAtom: serverEnvironment.configValueAtom,
  // The real phase: the shown one reads connected while the app returns.
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  environmentStateAtom: leadSupervision.environmentStateAtom,
  subscriptionAtom: serverEnvironment.leadSupervision,
  dispatchCommand: serverEnvironment.dispatchLeadSupervision,
  orchestrationCommand: orchestrationEnvironment.v2.dispatchCommand,
  threadShell: (ref) => appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)),
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  uuid: randomUUID,
  creationSource: "mobile",
});

const NOTICE_MS = 5_000;

/** Picks are action sheets; results are the native toast, with Undo while it holds. */
export function leadSupervisionSurface(m: MessageResolver): LeadSupervisionSurface {
  return {
    resolve: m,
    choose: (title, options) =>
      chooseOption(
        title,
        options.map((option) => ({ title: option, selected: false })),
      ),
    notify: (notice) => {
      if (notice.tone === "error") {
        alert(notice.message, notice.description ?? "");
        return () => {};
      }
      // The native toast stays until it is hidden, and a toast that replaces it tells nobody.
      const close = () => {
        clearTimeout(expiry);
        notice.onClose?.();
      };
      const hide = showToast({
        message: notice.message,
        actionTitle: notice.undo === undefined ? "" : m(msg("Undo")),
        onAction: () => {
          clearTimeout(expiry);
          notice.undo?.();
        },
        onDismiss: close,
      });
      const expiry = setTimeout(
        () => {
          hide();
          close();
        },
        notice.undo === undefined ? NOTICE_MS : LEAD_SUPERVISION_UNDO_MS,
      );
      return () => {
        clearTimeout(expiry);
        hide();
      };
    },
  };
}
