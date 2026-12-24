import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Notification } from "expo-notifications";
import { describe, expect, it, vi } from "vite-plus/test";
import { reconcileDeliveredAgentNotifications } from "./notificationBadge";

vi.mock("expo-notifications", () => ({}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

const environmentId = EnvironmentId.make("home");
const threadId = ThreadId.make("thread");

function delivered(identifier: string, data: Record<string, unknown>): Notification {
  return { request: { identifier, content: { data } } } as Notification;
}

function setup() {
  const direct = delivered("direct", {
    v: 1,
    notificationId: "a".repeat(64),
    environmentId,
    threadId,
  });
  const relay = delivered("relay", { deepLink: "/threads/work/thread" });
  const unrelated = delivered("unrelated", { event: "unrelated" });
  const remaining = new Map(
    [direct, relay, unrelated].map((item) => [item.request.identifier, item]),
  );
  const api = {
    getPresentedNotificationsAsync: async () => [...remaining.values()],
    dismissNotificationAsync: vi.fn(async (id: string) => {
      remaining.delete(id);
    }),
    setBadgeCountAsync: vi.fn(async () => true),
  };
  return { api, remaining };
}

describe("binary iOS agent badge", () => {
  it("clears the badge when the last direct alert is dismissed, even if a relay alert remains", async () => {
    const { api, remaining } = setup();
    await reconcileDeliveredAgentNotifications(api, { environmentId, threadId });
    expect([...remaining.keys()]).toEqual(["relay", "unrelated"]);
    expect(api.setBadgeCountAsync).toHaveBeenCalledWith(0);
    await reconcileDeliveredAgentNotifications(api, {
      environmentId: EnvironmentId.make("work"),
      threadId,
    });
    expect([...remaining.keys()]).toEqual(["unrelated"]);
    expect(api.setBadgeCountAsync).toHaveBeenCalledWith(0);
  });

  it("clears only relay alerts on cloud sign-out and clears all agent alerts when notifications are disabled", async () => {
    const { api, remaining } = setup();
    await reconcileDeliveredAgentNotifications(api, { transport: "relay" });
    expect([...remaining.keys()]).toEqual(["direct", "unrelated"]);
    expect(api.setBadgeCountAsync).not.toHaveBeenCalled();
    await reconcileDeliveredAgentNotifications(api, {});
    expect([...remaining.keys()]).toEqual(["unrelated"]);
    expect(api.setBadgeCountAsync).toHaveBeenCalledWith(0);
  });
});
