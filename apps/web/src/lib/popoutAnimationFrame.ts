export interface AnimationFrameWindow {
  readonly closed?: boolean;
  readonly performance: Pick<Performance, "now">;
  requestAnimationFrame: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame: (handle: number) => void;
}

export interface PopoutAnimationFrameBridge {
  readonly registerPopout: (popoutWindow: AnimationFrameWindow) => () => void;
}

interface PendingFrame {
  id: number;
  readonly callback: FrameRequestCallback;
  settled: boolean;
  mainHandle: number | null;
  readonly popoutHandles: Map<AnimationFrameWindow, number>;
}

const FALLBACK_ID_START = 0x4000_0000;
const FALLBACK_ID_MAX = 0x7fff_ffff;

function isPopoutClosed(popoutWindow: AnimationFrameWindow): boolean {
  try {
    return popoutWindow.closed === true;
  } catch {
    return true;
  }
}

function safeCancelAnimationFrame(target: AnimationFrameWindow, handle: number): void {
  try {
    target.cancelAnimationFrame(handle);
  } catch {
    // Ignore errors when a pop-out window has already been torn down.
  }
}

/**
 * Mirrors main-window `requestAnimationFrame` callbacks onto open thread pop-out windows.
 *
 * Wayland compositors such as Hyprland stop delivering `wl_surface.frame` callbacks to occluded
 * windows even with background throttling disabled, stalling main-window rAF while a visible
 * pop-out keeps ticking. Installed only while at least one pop-out is open.
 */
export function createPopoutAnimationFrameBridge(
  mainWindow: AnimationFrameWindow,
): PopoutAnimationFrameBridge {
  const popouts = new Set<AnimationFrameWindow>();
  const pending = new Map<number, PendingFrame>();
  let nextFallbackId = FALLBACK_ID_START;
  let installed = false;
  let nativeRequestAnimationFrame: AnimationFrameWindow["requestAnimationFrame"] | null = null;
  let nativeCancelAnimationFrame: AnimationFrameWindow["cancelAnimationFrame"] | null = null;

  const allocateFallbackId = (): number => {
    const id = nextFallbackId;
    nextFallbackId = nextFallbackId >= FALLBACK_ID_MAX ? FALLBACK_ID_START : nextFallbackId + 1;
    return id;
  };

  const restoreNative = () => {
    if (!installed) return;
    installed = false;
    // Clear tracked entries so post-restore native cancellations cannot be re-attached to a future pop-out.
    pending.clear();
    if (nativeRequestAnimationFrame !== null) {
      mainWindow.requestAnimationFrame = nativeRequestAnimationFrame;
      nativeRequestAnimationFrame = null;
    }
    if (nativeCancelAnimationFrame !== null) {
      mainWindow.cancelAnimationFrame = nativeCancelAnimationFrame;
      nativeCancelAnimationFrame = null;
    }
  };

  const cancelMainHandle = (handle: number) => {
    const cancel = nativeCancelAnimationFrame ?? mainWindow.cancelAnimationFrame;
    try {
      cancel.call(mainWindow, handle);
    } catch {
      // Ignore if the main window cannot cancel the handle.
    }
  };

  const invoke = (
    entry: PendingFrame,
    source: "main" | AnimationFrameWindow,
    rawTimestamp: number,
  ) => {
    if (entry.settled) return;
    entry.settled = true;
    pending.delete(entry.id);

    const mainHandle = entry.mainHandle;
    entry.mainHandle = null;
    if (source !== "main" && mainHandle !== null) {
      cancelMainHandle(mainHandle);
    }

    for (const [popoutWindow, handle] of entry.popoutHandles) {
      if (popoutWindow !== source) {
        safeCancelAnimationFrame(popoutWindow, handle);
      }
    }
    entry.popoutHandles.clear();

    // Child pop-out windows have a later performance.timeOrigin than the main window.
    const timestamp = source === "main" ? rawTimestamp : mainWindow.performance.now();
    entry.callback(timestamp);
  };

  const scheduleOnPopout = (entry: PendingFrame, popoutWindow: AnimationFrameWindow) => {
    if (entry.settled || entry.popoutHandles.has(popoutWindow)) return;
    if (isPopoutClosed(popoutWindow)) {
      unregisterPopout(popoutWindow);
      return;
    }
    try {
      const handle = popoutWindow.requestAnimationFrame((timestamp) => {
        invoke(entry, popoutWindow, timestamp);
      });
      if (!entry.settled) {
        entry.popoutHandles.set(popoutWindow, handle);
      }
    } catch {
      if (isPopoutClosed(popoutWindow)) {
        unregisterPopout(popoutWindow);
      }
    }
  };

  const bridgedRequestAnimationFrame = (callback: FrameRequestCallback): number => {
    const entry: PendingFrame = {
      id: 0,
      callback,
      settled: false,
      mainHandle: null,
      popoutHandles: new Map(),
    };

    const nativeRaf = nativeRequestAnimationFrame;
    if (nativeRaf !== null) {
      try {
        const handle = nativeRaf.call(mainWindow, (timestamp) => {
          invoke(entry, "main", timestamp);
        });
        entry.mainHandle = handle;
      } catch {
        entry.mainHandle = null;
      }
    }

    // Reuse the native main-window handle so native cancelAnimationFrame still works after restore.
    const id =
      entry.mainHandle !== null && !pending.has(entry.mainHandle)
        ? entry.mainHandle
        : allocateFallbackId();
    entry.id = id;

    if (!entry.settled) {
      pending.set(id, entry);
      for (const popoutWindow of Array.from(popouts)) {
        if (entry.settled) break;
        scheduleOnPopout(entry, popoutWindow);
      }
    }

    return id;
  };

  const bridgedCancelAnimationFrame = (handle: number): void => {
    const entry = pending.get(handle);
    if (!entry) {
      cancelMainHandle(handle);
      return;
    }
    entry.settled = true;
    pending.delete(handle);

    const mainHandle = entry.mainHandle;
    entry.mainHandle = null;
    if (mainHandle !== null) {
      cancelMainHandle(mainHandle);
    }

    for (const [popoutWindow, popoutHandle] of entry.popoutHandles) {
      safeCancelAnimationFrame(popoutWindow, popoutHandle);
    }
    entry.popoutHandles.clear();
  };

  const installBridge = () => {
    if (installed) return;
    nativeRequestAnimationFrame = mainWindow.requestAnimationFrame;
    nativeCancelAnimationFrame = mainWindow.cancelAnimationFrame;
    mainWindow.requestAnimationFrame = bridgedRequestAnimationFrame;
    mainWindow.cancelAnimationFrame = bridgedCancelAnimationFrame;
    installed = true;
  };

  const unregisterPopout = (popoutWindow: AnimationFrameWindow) => {
    if (!popouts.delete(popoutWindow)) return;
    for (const entry of pending.values()) {
      const handle = entry.popoutHandles.get(popoutWindow);
      if (handle === undefined) continue;
      entry.popoutHandles.delete(popoutWindow);
      safeCancelAnimationFrame(popoutWindow, handle);
    }
    if (popouts.size === 0) {
      restoreNative();
    }
  };

  const registerPopout = (popoutWindow: AnimationFrameWindow): (() => void) => {
    if (isPopoutClosed(popoutWindow)) return () => {};
    installBridge();
    popouts.add(popoutWindow);
    for (const entry of Array.from(pending.values())) {
      scheduleOnPopout(entry, popoutWindow);
    }
    return () => {
      unregisterPopout(popoutWindow);
    };
  };

  return { registerPopout };
}

let defaultBridge: PopoutAnimationFrameBridge | null = null;

export function registerPopoutAnimationFrameWindow(popoutWindow: AnimationFrameWindow): () => void {
  defaultBridge ??= createPopoutAnimationFrameBridge(window);
  return defaultBridge.registerPopout(popoutWindow);
}
