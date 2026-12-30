import { describe, expect, it, vi } from "vite-plus/test";

import {
  createPopoutAnimationFrameBridge,
  type AnimationFrameWindow,
} from "./popoutAnimationFrame";

interface FakeAnimationFrameWindow extends AnimationFrameWindow {
  closed: boolean;
  nowMs: number;
  readonly pending: Map<number, FrameRequestCallback>;
  readonly cancelled: number[];
  readonly flushNext: (timestamp?: number) => boolean;
  readonly flushAll: (timestamp?: number) => void;
}

function createFakeWindow(initialNowMs: number): FakeAnimationFrameWindow {
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];

  const fakeWindow: FakeAnimationFrameWindow = {
    closed: false,
    nowMs: initialNowMs,
    pending,
    cancelled,
    performance: {
      now: () => fakeWindow.nowMs,
    },
    requestAnimationFrame(callback) {
      const id = nextId++;
      pending.set(id, callback);
      return id;
    },
    cancelAnimationFrame(handle) {
      cancelled.push(handle);
      pending.delete(handle);
    },
    flushNext(timestamp = fakeWindow.nowMs) {
      const first = pending.entries().next();
      if (first.done) return false;
      const [id, callback] = first.value;
      pending.delete(id);
      callback(timestamp);
      return true;
    },
    flushAll(timestamp = fakeWindow.nowMs) {
      for (const [id, callback] of Array.from(pending.entries())) {
        pending.delete(id);
        callback(timestamp);
      }
    },
  };

  return fakeWindow;
}

describe("createPopoutAnimationFrameBridge", () => {
  it("delivers callbacks once with the main window clock when main rAF is stalled", () => {
    const main = createFakeWindow(42_000);
    const popout = createFakeWindow(16);
    const bridge = createPopoutAnimationFrameBridge(main);
    const unregister = bridge.registerPopout(popout);

    const callback = vi.fn<FrameRequestCallback>();
    main.requestAnimationFrame(callback);

    expect(main.pending.size).toBe(1);
    expect(popout.pending.size).toBe(1);

    // Popout ticks at its own origin (16ms), while main window stays stalled at 42_000ms.
    main.nowMs = 42_016;
    popout.flushNext(16);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(42_016);
    expect(main.pending.size).toBe(0);
    expect(main.cancelled).toEqual([1]);

    // Even if main later flushes, nothing else fires.
    main.flushAll(42_032);
    expect(callback).toHaveBeenCalledTimes(1);

    unregister();
  });

  it("cancels popout frames when the main window fires first", () => {
    const main = createFakeWindow(10_000);
    const popout = createFakeWindow(10);
    const bridge = createPopoutAnimationFrameBridge(main);
    const unregister = bridge.registerPopout(popout);

    const callback = vi.fn<FrameRequestCallback>();
    main.requestAnimationFrame(callback);

    main.flushNext(10_016);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(10_016);
    expect(popout.pending.size).toBe(0);
    expect(popout.cancelled).toEqual([1]);

    popout.flushAll(20);
    expect(callback).toHaveBeenCalledTimes(1);

    unregister();
  });

  it("cancels both main and popout handles via cancelAnimationFrame", () => {
    const main = createFakeWindow(5_000);
    const popoutA = createFakeWindow(10);
    const popoutB = createFakeWindow(20);
    const bridge = createPopoutAnimationFrameBridge(main);
    const unregisterA = bridge.registerPopout(popoutA);
    const unregisterB = bridge.registerPopout(popoutB);

    const callback = vi.fn<FrameRequestCallback>();
    const id = main.requestAnimationFrame(callback);

    main.cancelAnimationFrame(id);

    expect(main.pending.size).toBe(0);
    expect(popoutA.pending.size).toBe(0);
    expect(popoutB.pending.size).toBe(0);

    main.flushAll();
    popoutA.flushAll();
    popoutB.flushAll();
    expect(callback).not.toHaveBeenCalled();

    unregisterA();
    unregisterB();
  });

  it("delegates pre-popout native IDs cleanly to native cancelAnimationFrame", () => {
    const main = createFakeWindow(1_000);
    const popout = createFakeWindow(10);
    const bridge = createPopoutAnimationFrameBridge(main);

    const prePopoutCallback = vi.fn<FrameRequestCallback>();
    const nativeId = main.requestAnimationFrame(prePopoutCallback);

    const unregister = bridge.registerPopout(popout);
    main.cancelAnimationFrame(nativeId);

    expect(main.cancelled).toContain(nativeId);
    expect(main.pending.size).toBe(0);
    main.flushAll();
    expect(prePopoutCallback).not.toHaveBeenCalled();

    unregister();
  });

  it("restores native requestAnimationFrame and cancelAnimationFrame verbatim when the last popout closes", () => {
    const main = createFakeWindow(1_000);
    const nativeRaf = main.requestAnimationFrame;
    const nativeCaf = main.cancelAnimationFrame;
    const popoutA = createFakeWindow(10);
    const popoutB = createFakeWindow(20);
    const bridge = createPopoutAnimationFrameBridge(main);

    expect(main.requestAnimationFrame).toBe(nativeRaf);
    expect(main.cancelAnimationFrame).toBe(nativeCaf);

    const unregisterA = bridge.registerPopout(popoutA);
    const unregisterB = bridge.registerPopout(popoutB);
    expect(main.requestAnimationFrame).not.toBe(nativeRaf);
    expect(main.cancelAnimationFrame).not.toBe(nativeCaf);

    unregisterA();
    expect(main.requestAnimationFrame).not.toBe(nativeRaf);

    unregisterB();
    expect(main.requestAnimationFrame).toBe(nativeRaf);
    expect(main.cancelAnimationFrame).toBe(nativeCaf);
  });

  it("attaches already-pending callbacks when a new popout opens", () => {
    const main = createFakeWindow(20_000);
    const popoutA = createFakeWindow(10);
    const popoutB = createFakeWindow(20);
    const bridge = createPopoutAnimationFrameBridge(main);

    const unregisterA = bridge.registerPopout(popoutA);
    const callback = vi.fn<FrameRequestCallback>();
    main.requestAnimationFrame(callback);

    const unregisterB = bridge.registerPopout(popoutB);
    expect(popoutB.pending.size).toBe(1);

    main.nowMs = 20_016;
    popoutB.flushNext(20);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(20_016);
    expect(main.pending.size).toBe(0);
    expect(popoutA.pending.size).toBe(0);

    unregisterA();
    unregisterB();
  });

  it("handles popout closing or throwing mid-flight without losing pending callbacks", () => {
    const main = createFakeWindow(30_000);
    const brokenPopout = createFakeWindow(10);
    const healthyPopout = createFakeWindow(20);
    const bridge = createPopoutAnimationFrameBridge(main);

    const unregisterBroken = bridge.registerPopout(brokenPopout);
    const unregisterHealthy = bridge.registerPopout(healthyPopout);

    brokenPopout.closed = true;
    brokenPopout.requestAnimationFrame = () => {
      throw new Error("window closed");
    };
    brokenPopout.cancelAnimationFrame = () => {
      throw new Error("window closed");
    };

    const callback = vi.fn<FrameRequestCallback>();
    expect(() => main.requestAnimationFrame(callback)).not.toThrow();
    expect(healthyPopout.pending.size).toBe(1);

    // Unregistering a popout mid-flight cancels only its handles, keeping main + healthy intact.
    expect(() => unregisterBroken()).not.toThrow();

    main.nowMs = 30_016;
    healthyPopout.flushNext(20);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(30_016);

    unregisterHealthy();
  });

  it("allows cancelling a pending frame via native cancelAnimationFrame after the last popout closes", () => {
    const main = createFakeWindow(50_000);
    const nativeRaf = main.requestAnimationFrame;
    const nativeCaf = main.cancelAnimationFrame;
    const firstPopout = createFakeWindow(10);
    const secondPopout = createFakeWindow(20);
    const bridge = createPopoutAnimationFrameBridge(main);

    const unregisterFirst = bridge.registerPopout(firstPopout);
    const callback = vi.fn<FrameRequestCallback>();
    const id = main.requestAnimationFrame(callback);

    unregisterFirst();
    expect(main.requestAnimationFrame).toBe(nativeRaf);
    expect(main.cancelAnimationFrame).toBe(nativeCaf);

    main.cancelAnimationFrame(id);
    main.flushAll(50_016);
    expect(callback).not.toHaveBeenCalled();

    const unregisterSecond = bridge.registerPopout(secondPopout);
    expect(secondPopout.pending.size).toBe(0);
    secondPopout.flushAll(20);
    expect(callback).not.toHaveBeenCalled();

    unregisterSecond();
    expect(main.requestAnimationFrame).toBe(nativeRaf);
    expect(main.cancelAnimationFrame).toBe(nativeCaf);
  });
});
