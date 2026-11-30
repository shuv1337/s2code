import { expect, it } from "vite-plus/test";
import { m } from "../../i18n/messages";
import { iosPushSettingsFooter } from "./directIosPushSettingsCopy";

it("shows host session revocation instructions when a re-pair is rejected", () => {
  expect(iosPushSettingsFooter(m, "rejected")).toBe(
    "Revoke the original device session in Sharing & access on the host. Pairing again does not remove it.",
  );
});
