import { LEAD_SUPERVISION_UNDO_MS } from "@t3tools/client-runtime/state/lead-supervision-commands";
import { describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import { leadSupervisionControls, runLeadSupervisionMenuItem } from "./leadSupervisionControls";

const item = { id: "lead:bind:lead", label: "Make lead", disabled: false };
const resolve = ((message: unknown) => String(message)) as never;

describe("runLeadSupervisionMenuItem", () => {
  it("keeps an Undo toast for the Undo offer lifetime and leaves other toasts at their default", async () => {
    using add = vi.spyOn(toastManager, "add").mockReturnValue("toast-1");
    using perform = vi
      .spyOn(leadSupervisionControls, "perform")
      .mockImplementation((_item, surface) => {
        surface.notify({ tone: "success", message: "Changed", undo: () => {} });
        surface.notify({ tone: "success", message: "No undo" });
        return Promise.resolve(null);
      });

    await runLeadSupervisionMenuItem(item, resolve);

    expect(LEAD_SUPERVISION_UNDO_MS).toBe(30_000);
    expect(perform).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        timeout: LEAD_SUPERVISION_UNDO_MS,
        actionProps: expect.objectContaining({ children: "Undo" }),
      }),
    );
    expect(add.mock.calls[1]?.[0]).not.toHaveProperty("timeout");
  });
});
