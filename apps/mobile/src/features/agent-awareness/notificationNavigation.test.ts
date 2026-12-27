import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NotificationResponse } from "expo-notifications";
import * as Notifications from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { setAndroidThreadOnScreen } from "./androidNotifications";
import {
  installAgentNotificationNavigation,
  setAgentNotificationPathname,
  showAgentNotificationThread,
} from "./notificationNavigation";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  extractAgentNotificationTarget,
  routeAgentNotificationResponseOnce,
  type AgentNotificationTarget,
} from "./notificationPayload";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";

const readyQueue = vi.hoisted(() => [] as Array<() => void>);

vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
  getLastNotificationResponseAsync: vi.fn(),
  clearLastNotificationResponseAsync: vi.fn(),
}));
vi.mock("../../lib/rootNavigation", () => ({
  whenRootNavigationReady: (callback: () => void) => {
    readyQueue.push(callback);
  },
}));
vi.mock("../../native/androidLaunchIntent", () => ({
  consumeAndroidLaunchIntent: vi.fn(),
}));
vi.mock("./androidNotifications", () => ({ setAndroidThreadOnScreen: vi.fn() }));
vi.mock("react-native", () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));
vi.mock("./notificationBadge", () => ({
  refreshIosAgentBadge: vi.fn(),
  reconcileIosAgentNotifications: vi.fn(),
}));

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

afterEach(() => {
  readyQueue.length = 0;
  vi.restoreAllMocks();
});

describe("consumeLastAgentNotificationResponse", () => {
  it("reports routing failures before clearing the response", async () => {
    const cause = new Error("notification routing unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({}, "notification-route") as NotificationResponse;
    const clearLastResponse = vi.fn(() => Promise.resolve());

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse,
      handleResponse: () => {
        throw cause;
      },
    });

    expect(clearLastResponse).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        _tag: "NotificationNavigationError",
        operation: "route",
        notificationId: "notification-route",
      }),
    );
  });
});

const direct = {
  v: 1,
  notificationId: "a".repeat(64),
  environmentId: "env",
  threadId: "thread",
  runId: "run",
};

describe("extractAgentNotificationTarget", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationTarget(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toEqual({ environmentId: "env", threadId: "thread", transport: "relay" });
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationTarget(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toMatchObject({ environmentId: "env 1", threadId: "thread/2" });
  });

  it("falls back to ids when explicit deep link is not an agent thread route", () => {
    expect(
      extractAgentNotificationTarget(
        responseWithData({
          deepLink: "/",
          environmentId: "env",
          threadId: "thread",
        }),
      ),
    ).toMatchObject({ environmentId: "env", threadId: "thread" });
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationTarget(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(extractAgentNotificationTarget(responseWithData({ deepLink: "/settings" }))).toBeNull();
    expect(
      extractAgentNotificationTarget(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationTarget(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationTarget({})).toBeNull();
  });

  it("parses direct APNs v1 without treating a legacy deep link as authoritative", () => {
    expect(
      extractAgentNotificationTarget(
        responseWithData({
          ...direct,
          deepLink: "/threads/other/thread",
        }),
      ),
    ).toMatchObject({ ...direct, transport: "direct" });
    const { runId: _runId, ...withoutRun } = direct;
    expect(extractAgentNotificationTarget(responseWithData(withoutRun))).not.toHaveProperty(
      "runId",
    );
  });

  it.each([{ v: 2 }, { runId: "" }, { notificationId: "missing" }, { threadId: "" }])(
    "rejects invalid versioned data without falling back to relay: %o",
    (invalid) => {
      expect(
        extractAgentNotificationTarget(
          responseWithData({
            ...direct,
            ...invalid,
            deepLink: "/threads/other/thread",
          }),
        ),
      ).toBeNull();
    },
  );
});

describe("foreground notification behavior", () => {
  it("suppresses a banner only for the exact visible conversation", () => {
    const { notification } = responseWithData(direct) as NotificationResponse;
    const visible = extractAgentNotificationTarget({ notification })!;
    expect(foregroundNotificationBehavior(notification, [visible]).shouldShowBanner).toBe(false);
    for (const data of [
      { ...direct, environmentId: "other" },
      { ...direct, threadId: "other" },
    ]) {
      const other = extractAgentNotificationTarget(responseWithData(data))!;
      expect(foregroundNotificationBehavior(notification, [other]).shouldShowBanner).toBe(true);
      expect(foregroundNotificationBehavior(notification, [other, visible]).shouldShowBanner).toBe(
        false,
      );
    }
    expect(foregroundNotificationBehavior(notification, []).shouldShowBanner).toBe(true);
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("retries a failed initial response and deduplicates it after navigation succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({ deepLink: "/threads/env/thread" }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("navigation not ready");
    });
    const clearLastResponse = vi.fn(() => Promise.resolve());
    const consume = () =>
      consumeLastAgentNotificationResponse({
        getLastResponse: () => Promise.resolve(response),
        clearLastResponse,
        handleResponse: (response) =>
          routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
      });

    await consume();
    expect(handledResponseIds.size).toBe(0);
    expect(clearLastResponse).not.toHaveBeenCalled();

    await consume();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: "env",
        threadId: "thread",
      }),
    );
    expect(clearLastResponse).toHaveBeenCalledOnce();

    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("discards malformed destination ids without leaving the response pending", async () => {
    const response = responseWithData({
      environmentId: "env",
      threadId: "\ud800",
    }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn();
    const clearLastResponse = vi.fn(() => Promise.resolve());

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse,
      handleResponse: (response) =>
        routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
    });

    expect(navigate).not.toHaveBeenCalled();
    expect(clearLastResponse).toHaveBeenCalledOnce();
    expect(handledResponseIds.has("native:notification-1")).toBe(true);
  });

  it("does not navigate twice when the initial and listener responses refer to one notification", () => {
    const handledResponseIds = new Set<string>();
    const navigations: Array<AgentNotificationTarget> = [];
    const response = responseWithData(direct);

    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response: responseWithData(direct, "second-native-id"),
      navigate: (deepLink) => navigations.push(deepLink),
    });
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate: (deepLink) => navigations.push(deepLink),
    });

    expect(navigations).toEqual([{ ...direct, transport: "direct" }]);
  });
});

describe("installAgentNotificationNavigation", () => {
  const flushReady = () => {
    for (const callback of readyQueue.splice(0)) callback();
  };

  it.each([false, true])(
    "waits for root navigation readiness to consume the cold-start notification intent and keeps routing when cleanup rejects: %s",
    async (cleanupRejects) => {
      const response = responseWithData({ deepLink: "/threads/env/cold" }) as NotificationResponse;
      const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
      const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
      const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
      getLastResponse.mockReset().mockResolvedValue(response);
      clearLastResponse.mockReset().mockResolvedValue();
      consumeLaunchIntent.mockReset().mockImplementation(async () => {
        if (cleanupRejects) throw new Error("native bridge failed");
        return true;
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const navigate = vi.fn();
      const dispose = installAgentNotificationNavigation(navigate);

      try {
        await getLastResponse.mock.results[0]!.value;
        expect(navigate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ threadId: "cold", transport: "relay" }),
        );
        expect(clearLastResponse).toHaveBeenCalledOnce();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        await clearLastResponse.mock.results[0]!.value;
        await Promise.resolve();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        flushReady();
        expect(consumeLaunchIntent).toHaveBeenCalledExactlyOnceWith("notification");
        await consumeLaunchIntent.mock.results[0]!.value.catch(() => {});
        expect(warn).toHaveBeenCalledTimes(cleanupRejects ? 1 : 0);

        const handleResponse = vi
          .mocked(Notifications.addNotificationResponseReceivedListener)
          .mock.calls.at(-1)![0];
        handleResponse(response);
        expect(navigate).toHaveBeenCalledTimes(1);
        handleResponse(
          responseWithData(
            { deepLink: "/threads/env/warm" },
            "notification-2",
          ) as NotificationResponse,
        );
        expect(navigate).toHaveBeenCalledTimes(2);
        expect(navigate).toHaveBeenLastCalledWith(
          expect.objectContaining({ threadId: "warm", transport: "relay" }),
        );
      } finally {
        dispose();
      }
    },
  );

  it("keeps only the open thread's alerts quiet when its id has a colon", async () => {
    vi.mocked(Notifications.getLastNotificationResponseAsync).mockReset().mockResolvedValue(null);
    const dispose = installAgentNotificationNavigation(vi.fn());
    const { handleNotification } = vi
      .mocked(Notifications.setNotificationHandler)
      .mock.calls.at(-1)![0]!;
    const showsBanner = async (threadId: string) => {
      const deepLink = `/threads/env/${encodeURIComponent(threadId)}`;
      const { notification } = responseWithData({ deepLink }) as NotificationResponse;
      return (await handleNotification(notification)).shouldShowBanner;
    };

    const hideThread = showAgentNotificationThread({
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("mcp:launch:1"),
    });
    try {
      setAgentNotificationPathname("/threads/env/mcp:launch:1/files");
      expect(setAndroidThreadOnScreen).toHaveBeenLastCalledWith("/threads/env/mcp%3Alaunch%3A1");
      expect(await showsBanner("mcp:launch:1")).toBe(false);
      expect(await showsBanner("mcp:launch:2")).toBe(true);

      // React Navigation's path while the side inspector is open on a wide layout.
      setAgentNotificationPathname("/threads/env/mcp:launch:1?inspector=%5Bobject%20Object%5D");
      expect(setAndroidThreadOnScreen).toHaveBeenLastCalledWith("/threads/env/mcp%3Alaunch%3A1");
      expect(await showsBanner("mcp:launch:1")).toBe(false);
      expect(await showsBanner("mcp:launch:2")).toBe(true);

      hideThread();
      setAgentNotificationPathname("/");
      expect(setAndroidThreadOnScreen).toHaveBeenLastCalledWith(null);
      expect(await showsBanner("mcp:launch:1")).toBe(true);
    } finally {
      hideThread();
      setAgentNotificationPathname("/");
      dispose();
    }
  });

  it("skips consuming the cold-start notification intent if disposed before root navigation is ready", async () => {
    const response = responseWithData({
      deepLink: "/threads/env/disposed",
    }) as NotificationResponse;
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
    const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockResolvedValue();
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const navigate = vi.fn();
    const disposeAfterClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    disposeAfterClear();
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    let resolveClear!: () => void;
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const disposeDuringClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    disposeDuringClear();
    resolveClear();
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(readyQueue).toHaveLength(0);
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();
  });
});
