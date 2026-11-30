import { EnvironmentId } from "@t3tools/contracts";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import { describe, expect, it, vi } from "vite-plus/test";
import type { IosPushPreference } from "../../persistence/mobile-preferences";
import {
  createDirectIosPushRegistration,
  defaultIosPushPreference,
  excludesRelayAlerts,
  relayAlertExclusionExpiry,
} from "./directIosPushRegistration";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const native = { token: "aabb", topic: "dev.example.app", apsEnvironment: "sandbox" } as const;
type Dependencies = Parameters<typeof createDirectIosPushRegistration>[0];
type AcceptedRegistration = Exclude<Awaited<ReturnType<Dependencies["register"]>>, "rejected">;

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
      return {};
    }),
    unregister: vi.fn<Dependencies["unregister"]>(async (id) => {
      registered.delete(id);
      return "removed";
    }),
    syncRelay: vi.fn<Dependencies["syncRelay"]>(async () => {
      relayExclusions.clear();
      for (const [id, preference] of saved) {
        if (excludesRelayAlerts(preference)) relayExclusions.add(id);
      }
    }),
    report: vi.fn<Dependencies["report"]>(),
    now: vi.fn(() => 0),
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
      deliveryExpiresAt: "1970-01-01T00:05:00.000Z",
      triggers: { approval: true, input: true, completion: true, failure: true },
      preview: "generic",
    });
    expect(registered.has(work)).toBe(false);
    expect([...relayExclusions]).toEqual([home]);
  });

  it("reconciles preference changes and token rotation on the same registration", async () => {
    const { client, deps, registered } = setup();
    await client.update(home, () => defaultIosPushPreference);
    await client.update(home, (current) =>
      current?.state === "enabled"
        ? {
            ...current,
            triggers: { ...current.triggers, failure: false },
            preview: "title",
          }
        : current,
    );
    deps.readNativeRegistration.mockResolvedValue({ ...native, token: "ccee" });
    await client.sync(home);
    expect(registered.get(home)).toMatchObject({
      token: "ccee",
      preview: "title",
      triggers: { failure: false },
    });
    expect(deps.syncRelay).toHaveBeenCalledOnce();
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
    const { client, deps, saved, registered, relayExclusions } = setup();
    const putStarted = Promise.withResolvers<void>();
    const durableOptOut = Promise.withResolvers<void>();
    const releasePut = Promise.withResolvers<AcceptedRegistration>();
    deps.report.mockImplementation((_, status) => {
      if (status === "pending-unregister") durableOptOut.resolve();
    });
    deps.register.mockImplementationOnce(async () => {
      putStarted.resolve();
      return releasePut.promise;
    });
    const enable = client.update(home, () => defaultIosPushPreference);
    await putStarted.promise;
    const disable = client.disable(home);
    await durableOptOut.promise;
    expect(saved.get(home)).toMatchObject({ state: "pending-unregister" });
    expect(deps.unregister).not.toHaveBeenCalled();
    releasePut.resolve({});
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
    expect(saved.get(home)).toMatchObject({ state: "pending-unregister" });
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

  it.each(["credential discarded", "DELETE forbidden"] as const)(
    "surfaces %s as a durable revocation notice that can be cleared once revoked",
    async (reason) => {
      const { client, deps, saved, relayExclusions } = setup();
      await client.update(home, () => defaultIosPushPreference);
      if (reason === "credential discarded") deps.connection.mockReturnValue("offline");
      else deps.unregister.mockResolvedValueOnce("forbidden");
      expect(
        await client.disable(home, {
          discardCredentials: reason === "credential discarded",
          label: "Home",
        }),
      ).toBe("revoke-needed");
      expect(saved.get(home)).toMatchObject({ state: "revoke-needed", label: "Home" });
      const relaunched = createDirectIosPushRegistration(deps);
      deps.connection.mockReturnValue("ready");
      deps.unregister.mockClear();
      expect(await relaunched.sync(home)).toBe("revoke-needed");
      expect(deps.unregister).not.toHaveBeenCalled();
      expect(await relaunched.confirmRevoked(home)).toBe("off");
      expect(relayExclusions.has(home)).toBe(false);
    },
  );

  it("does not block opt-out on hung relay handoff or restoration", async () => {
    const { client, deps, saved } = setup();
    const handoffStarted = Promise.withResolvers<void>();
    const relay = Promise.withResolvers<void>();
    deps.syncRelay.mockImplementation(() => {
      handoffStarted.resolve();
      return relay.promise;
    });
    const enabling = client.update(home, () => defaultIosPushPreference);
    await handoffStarted.promise;
    expect(await client.disable(home)).toBe("off");
    expect(saved.has(home)).toBe(false);
    expect(deps.unregister).not.toHaveBeenCalled();
    relay.resolve();
    await enabling;
    expect(deps.register).not.toHaveBeenCalled();
  });

  it("updates privacy without asking the relay to resync unchanged exclusions", async () => {
    const { client, deps, registered } = setup();
    await client.update(home, () => ({ ...defaultIosPushPreference, preview: "title" }));
    const blockedRelay = Promise.withResolvers<void>();
    deps.syncRelay.mockImplementation(() => blockedRelay.promise);
    expect(
      await client.update(home, (current) =>
        current?.state === "enabled" ? { ...current, preview: "generic" } : current,
      ),
    ).toBe("registered");
    expect(registered.get(home)?.preview).toBe("generic");
    expect(deps.syncRelay).toHaveBeenCalledOnce();
  });

  it("replays a token rotation signaled while a background PUT is in flight", async () => {
    const { client, deps, registered } = setup();
    await client.update(home, () => defaultIosPushPreference);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<AcceptedRegistration>();
    deps.register.mockImplementationOnce(async () => {
      started.resolve();
      return release.promise;
    });
    const refresh = client.sync(home);
    await started.promise;
    deps.readNativeRegistration.mockResolvedValue({ ...native, token: "ccee" });
    const rotation = client.sync(home);
    release.resolve({});
    await Promise.all([refresh, rotation]);
    expect(registered.get(home)?.token).toBe("ccee");
    expect(deps.syncRelay).toHaveBeenCalledOnce();
  });

  it("does not let an obsolete relay handoff register after opt-out and re-enable", async () => {
    const { client, deps, relayExclusions } = setup();
    const old = Promise.withResolvers<void>();
    const fresh = Promise.withResolvers<void>();
    const oldStarted = Promise.withResolvers<void>();
    const freshStarted = Promise.withResolvers<void>();
    deps.syncRelay.mockImplementationOnce(() => {
      oldStarted.resolve();
      return old.promise;
    });
    const first = client.update(home, () => defaultIosPushPreference);
    await oldStarted.promise;
    expect(await client.disable(home)).toBe("off");
    deps.syncRelay.mockImplementationOnce(async () => {
      freshStarted.resolve();
      await fresh.promise;
      relayExclusions.add(home);
    });
    const second = client.update(home, () => defaultIosPushPreference);
    await freshStarted.promise;
    old.resolve();
    await first;
    expect(deps.register).not.toHaveBeenCalled();
    fresh.resolve();
    expect(await second).toBe("registered");
  });

  it("restores relay routing on a definitive first PUT rejection and keeps the actionable status after restart", async () => {
    const { client, deps, saved, relayExclusions } = setup();
    deps.register.mockResolvedValueOnce("rejected");
    expect(await client.update(home, () => defaultIosPushPreference)).toBe("rejected");
    expect(saved.get(home)).toMatchObject({ registration: "rejected" });
    expect(relayExclusions.has(home)).toBe(false);
    expect(deps.report).toHaveBeenLastCalledWith(home, "rejected");
    const relaunched = createDirectIosPushRegistration(deps);
    expect(await relaunched.sync(home)).toBe("rejected");
    expect(deps.register).toHaveBeenCalledOnce();
    deps.connection.mockReturnValue("offline");
    expect(await relaunched.disable(home, { discardCredentials: true })).toBe("off");
    expect(saved.has(home)).toBe(false);
    expect(deps.unregister).not.toHaveBeenCalled();
  });

  it("keeps relay excluded when PUT may have succeeded despite an ambiguous response", async () => {
    const { client, deps, saved, relayExclusions } = setup();
    deps.register.mockRejectedValueOnce(new Error("response lost"));
    expect(await client.update(home, () => defaultIosPushPreference)).toBe("waiting");
    expect(saved.get(home)).toMatchObject({ registration: "attempting" });
    deps.register.mockResolvedValueOnce("rejected");
    expect(await createDirectIosPushRegistration(deps).sync(home)).toBe("rejected");
    expect(relayExclusions.has(home)).toBe(true);
  });

  it.each([false, true])(
    "cancels a failed relay handoff locally (discarding credentials: %s)",
    async (discardCredentials) => {
      const { client, deps, saved, relayExclusions } = setup();
      deps.syncRelay.mockImplementationOnce(async () => {
        relayExclusions.add(home);
        throw new Error("Relay response lost");
      });
      expect(await client.update(home, () => defaultIosPushPreference)).toBe("waiting");
      expect(saved.get(home)).toMatchObject({ registration: "handoff" });
      if (discardCredentials) deps.connection.mockReturnValue("offline");
      expect(await client.disable(home, { discardCredentials })).toBe("off");
      expect(deps.register).not.toHaveBeenCalled();
      expect(deps.unregister).not.toHaveBeenCalled();
      expect(relayExclusions.has(home)).toBe(false);
      expect(saved.has(home)).toBe(false);
    },
  );

  it("keeps host delivery bounded after a lost full-deadline ack and retries before reporting registered", async () => {
    const { client, deps, saved, relayExclusions } = setup();
    const deadlines: Array<string | undefined> = [];
    deps.syncRelay.mockImplementation(async () => {
      const preference = saved.get(home);
      deadlines.push(preference && relayAlertExclusionExpiry(preference));
      if (deadlines.length === 2) throw new Error("Full deadline was not acknowledged");
      relayExclusions.add(home);
    });
    const first = "1970-01-01T01:00:00.000Z";
    const renewed = "1970-01-01T02:00:00.000Z";
    deps.register.mockResolvedValueOnce({ sessionExpiresAt: first });
    expect(await client.update(home, () => defaultIosPushPreference)).toBe("waiting");
    expect(deadlines).toEqual(["1970-01-01T00:05:00.000Z", first]);
    expect(deps.register.mock.calls.map(([, payload]) => payload.deliveryExpiresAt)).toEqual([
      "1970-01-01T00:05:00.000Z",
    ]);
    expect(await client.sync(home)).toBe("registered");
    expect(deps.register.mock.lastCall?.[1].deliveryExpiresAt).toBe(first);
    deps.register.mockResolvedValueOnce({ sessionExpiresAt: renewed });
    expect(await client.sync(home)).toBe("registered");
    expect(saved.get(home)).toMatchObject({ sessionExpiresAt: renewed });
    expect(deadlines).toEqual(["1970-01-01T00:05:00.000Z", first, first, renewed]);
    deps.now.mockReturnValue(7_200_000);
    const next = "1970-01-01T03:00:00.000Z";
    deps.register.mockResolvedValueOnce({ sessionExpiresAt: next });
    expect(await client.sync(home)).toBe("registered");
    expect(deadlines.slice(-2)).toEqual(["1970-01-01T02:05:00.000Z", next]);
  });
});
