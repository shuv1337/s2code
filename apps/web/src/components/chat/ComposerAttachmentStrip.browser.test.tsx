import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import { DraftId } from "../../composerDraftStore";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { closeThreadPopout, openThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";
import { PortalContainerContext } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import {
  ComposerAttachButton,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
} from "./ComposerAttachmentStrip";

it("lays a right-to-left attached file name out right to left", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية.pdf";
  const file = {
    type: "file",
    id: "file-1",
    name,
    mimeType: "application/pdf",
    sizeBytes: 5,
    file: new File(["%PDF-"], name, { type: "application/pdf" }),
  } satisfies ComposerFileAttachment;
  await using screen = await render(
    <ComposerAttachmentFileList
      files={[file]}
      resolvedTheme="light"
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      fileStagingLimit={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onPreviewFile={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  await expect.element(screen.getByText(name, { exact: true })).toHaveAttribute("dir", "rtl");
});

it("opens a picture tapped in the middle on touch screens instead of removing it", async () => {
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const image: ComposerImageAttachment = {
    type: "image",
    id: "image-1",
    name: "picture.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["image"], "picture.png", { type: "image/png" }),
  };
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[image]}
      expandedImages={[image]}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  const preview = screen.getByRole("button", { name: "Preview picture.png" }).element();
  const remove = screen.getByRole("button", { name: "Remove picture.png" }).element();
  const buttonAtCenterOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      ?.closest("button");
  };
  expect(buttonAtCenterOf(preview)).toBe(preview);
  expect(buttonAtCenterOf(remove)).toBe(remove);
});

it("opens the attach menu in a thread pop-out when the main window rAF is stalled", async () => {
  const iframe = document.createElement("iframe");
  iframe.style.width = "640px";
  iframe.style.height = "480px";
  document.body.appendChild(iframe);
  const popoutWindow = iframe.contentWindow;
  if (popoutWindow === null) {
    iframe.remove();
    throw new Error("Expected popout iframe contentWindow");
  }

  let nextStalledId = 1;
  const stalledMainRaf = vi.fn<typeof window.requestAnimationFrame>(() => nextStalledId++);
  const stalledMainCaf = vi.fn<typeof window.cancelAnimationFrame>(() => {});
  const originalRaf = window.requestAnimationFrame;
  const originalCaf = window.cancelAnimationFrame;

  const threadRef: ScopedThreadRef = {
    environmentId: EnvironmentId.make("env-popout-raf"),
    threadId: ThreadId.make("thread-popout-raf"),
  };

  using _openSpy = vi.spyOn(window, "open").mockReturnValue(popoutWindow);
  using _cleanup = {
    [Symbol.dispose]: () => {
      closeThreadPopout(threadRef);
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCaf;
      iframe.remove();
    },
  };

  // Simulate an occluded Wayland/Hyprland main window whose rAF never delivers frames.
  window.requestAnimationFrame = stalledMainRaf;
  window.cancelAnimationFrame = stalledMainCaf;

  const opened = await openThreadPopout(threadRef, async () => ({
    ChatView: (() => null) as unknown as typeof import("../ChatView").default,
    ensurePierreIconSprite: () => {},
  }));
  expect(opened).toBe(true);

  const popout = useThreadPopoutStore.getState().popouts.at(-1);
  expect(popout?.window).toBe(popoutWindow);
  if (!popout) throw new Error("Expected popout entry");

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout.window}>
        <PortalContainerContext value={popout.popups}>
          <SharedTooltipProvider>
            <ComposerAttachButton
              maxFileBytes={1024 * 1024}
              onOpenPicker={() => {}}
              onAddSecret={() => {}}
            />
          </SharedTooltipProvider>
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.chat,
    ),
  );

  const trigger = popout.chat.querySelector<HTMLButtonElement>(
    'button[aria-label="Attach files or a secret"]',
  );
  expect(trigger).not.toBeNull();
  if (!trigger) throw new Error("Expected attach trigger button");
  const popoutView = popout.window as Window & typeof globalThis;
  const rect = trigger.getBoundingClientRect();
  const clientX = Math.round(rect.left + rect.width / 2) || 10;
  const clientY = Math.round(rect.top + rect.height / 2) || 10;
  trigger.dispatchEvent(
    new popoutView.PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: "mouse",
      width: 1,
      height: 1,
      clientX,
      clientY,
      button: 0,
      buttons: 1,
    }),
  );
  trigger.dispatchEvent(
    new popoutView.MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      button: 0,
      buttons: 1,
      detail: 1,
    }),
  );
  trigger.dispatchEvent(
    new popoutView.PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: "mouse",
      width: 1,
      height: 1,
      clientX,
      clientY,
      button: 0,
    }),
  );
  trigger.dispatchEvent(
    new popoutView.MouseEvent("mouseup", {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      button: 0,
      detail: 1,
    }),
  );
  trigger.dispatchEvent(
    new popoutView.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      button: 0,
      detail: 1,
    }),
  );

  await vi.waitFor(() => {
    const text = popout.popups.textContent ?? "";
    expect(text).toContain("Files…");
    expect(text).toContain("Secret…");
  });

  // Closing the last popout must restore the pre-popout main window rAF/cAF verbatim.
  closeThreadPopout(threadRef);
  expect(window.requestAnimationFrame).toBe(stalledMainRaf);
  expect(window.cancelAnimationFrame).toBe(stalledMainCaf);
});
