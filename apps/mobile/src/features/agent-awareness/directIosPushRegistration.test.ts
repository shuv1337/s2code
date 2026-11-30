import { EnvironmentId } from "@t3tools/contracts";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import { describe, expect, it, vi } from "vite-plus/test";
import type { IosPushPreference } from "../../persistence/mobile-preferences";
import {
  createDirectIosPushRegistration,
  defaultIosPushPreference,
} from "./directIosPushRegistration";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const native = { token: "aabb", topic: "dev.example.app", apsEnvironment: "sandbox" } as const;
type Dependencies = Parameters<typeof createDirectIosPushRegistration>[0];

function setup() {
  const saved = new Map<EnvironmentId, IosPushPreference>();
  const registered = new Map<EnvironmentId, IosPushRegistration>();
  const relayExclusions = new Set<EnvironmentId>();
  const deps = {
    load: async (id) => saved.get(id),
    save: async (id, change) => {
      const next = change(saved.get(id));
      if (next) saved.set(id, next);
      else saved.delete(id);
      return next;
    },
    readNativeRegistration: vi
      .fn<Dependencies["readNativeRegistration"]>()
      .mockResolvedValue(native),
    connection: vi.fn<Dependencies["connection"]>().mockReturnValue("ready"),
    register: vi.fn<Dependencies["register"]>(async (id, payload) => {
      expect(relayExclusions.has(id)).toBe(true);
      registered.set(id, payload);
    }),
    unregister: vi.fn<Dependencies["unregister"]>(async (id) => {
      registered.delete(id);
    }),
    syncRelay: vi.fn<Dependencies["syncRelay"]>(async () => {
      relayExclusions.clear();
      for (const id of saved.keys()) relayExclusions.add(id);
    }),
    report: vi.fn<Dependencies["report"]>(),
  } satisfies Dependencies;
  return {
    deps,
    saved,
    registered,
    relayExclusions,
    client: createDirectIosPushRegistration(deps),
  };
}

describe("direct iOS push registration", () => {
  it("opts in per environment, with all triggers enabled and generic previews", async () => {
    const { client, registered, relayExclusions } = setup();
    expect(await client.sync(work)).toBe("off");
    expect(await client.update(home, () => defaultIosPushPreference)).toBe("registered");
    expect(registered.get(home)).toEqual({
      ...native,
      triggers: { approval: true, input: true, completion: true, failure: true },
      preview: "generic",
    });
    expect(registered.has(work)).toBe(false);
    expect([...relayExclusions]).toEqual([home]);
  });

  it("reconciles preference changes and token rotation on the same registration", async () => {
    const { client, deps, registered } = setup();
    await client.update(home, () => defaultIosPushPreference);
    await client.update(home, () => ({
      ...defaultIosPushPreference,
      triggers: { ...defaultIosPushPreference.triggers, failure: false },
      preview: "title",
    }));
    deps.readNativeRegistration.mockResolvedValue({ ...native, token: "ccee" });
    await client.sync(home);
    expect(registered.get(home)).toMatchObject({
      token: "ccee",
      preview: "title",
      triggers: { failure: false },
    });
  });

  it.each(["permission", "unavailable"] as const)(
    "does not register when native registration reports %s",
    async (status) => {
      const { client, deps } = setup();
      deps.readNativeRegistration.mockResolvedValue(status);
      expect(await client.update(home, () => defaultIosPushPreference)).toBe(status);
      expect(deps.register).not.toHaveBeenCalled();
      expect(deps.syncRelay).not.toHaveBeenCalled();
    },
  );

  it("does not send a token to a host without the advertised capability", async () => {
    const { client, deps } = setup();
    deps.connection.mockReturnValue("unsupported");
    expect(await client.update(home, () => defaultIosPushPreference)).toBe("unavailable");
    expect(deps.readNativeRegistration).not.toHaveBeenCalled();
    expect(deps.register).not.toHaveBeenCalled();
  });

  it("waits to register until the relay has accepted the exclusion", async () => {
    const { client, deps, registered } = setup();
    deps.syncRelay.mockRejectedValueOnce(new Error("relay offline"));
    expect(await client.update(home, () => defaultIosPushPreference)).toBe("waiting");
    expect(registered.has(home)).toBe(false);
    expect(await client.sync(home)).toBe("registered");
  });

  it("serializes disable behind a registration and removes it before restoring relay alerts", async () => {
    const { client, registered, relayExclusions } = setup();
    const enable = client.update(home, () => defaultIosPushPreference);
    const disable = client.disable(home);
    expect(await enable).toBe("registered");
    expect(await disable).toBe("off");
    expect(registered.has(home)).toBe(false);
    expect(relayExclusions.has(home)).toBe(false);
  });

  it("persists an offline removal and flushes it after reconnection, even after remount", async () => {
    const { client, deps, saved, registered, relayExclusions } = setup();
    await client.update(home, () => defaultIosPushPreference);
    await client.update(work, () => defaultIosPushPreference);
    deps.connection.mockReturnValue("offline");
    expect(await client.disable(home)).toBe("pending-unregister");
    expect(saved.get(home)).toEqual({ state: "pending-unregister" });
    expect(relayExclusions.has(home)).toBe(true);
    expect(deps.unregister).not.toHaveBeenCalled();

    const resumed = createDirectIosPushRegistration(deps);
    deps.connection.mockReturnValue("ready");
    deps.unregister.mockRejectedValueOnce(new Error("request lost"));
    expect(await resumed.sync(home)).toBe("pending-unregister");
    expect(saved.get(home)?.state).toBe("pending-unregister");
    expect(await resumed.sync(home)).toBe("off");
    expect(saved.has(home)).toBe(false);
    expect(registered.has(home)).toBe(false);
    expect(registered.has(work)).toBe(true);
    expect([...relayExclusions]).toEqual([work]);
  });
});
