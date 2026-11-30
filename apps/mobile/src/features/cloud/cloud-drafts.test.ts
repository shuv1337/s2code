import {
  EnvironmentRegistry,
  RelayConnectionTarget,
  type ConnectionCatalogEntry,
  type NetworkStatus,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  createDirectIosPushRegistration,
  defaultIosPushPreference,
} from "../agent-awareness/directIosPushRegistration";
import type { IosPushPreference } from "../../persistence/mobile-preferences";
import { removeCloudEnvironmentsEffect } from "./cloud-drafts";

const mocks = vi.hoisted(() => ({
  stopAlerts:
    vi.fn<typeof import("../agent-awareness/directIosPush").stopDirectIosPushForDisconnect>(),
  archive: vi.fn(async () => {}),
}));

vi.mock("../agent-awareness/directIosPush", () => ({
  stopDirectIosPushForDisconnect: mocks.stopAlerts,
}));
vi.mock("../../state/use-composer-drafts", () => ({ archiveCloudComposerDrafts: mocks.archive }));
vi.mock("../../connection/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  return { connectionAtomRuntime: Atom.runtime(Layer.empty) };
});

it.effect(
  "preserves a revocation notice before forgetting a cold-start relay-only environment",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("old-account-host");
      const target = new RelayConnectionTarget({ environmentId, label: "Old account host" });
      let saved: IosPushPreference | undefined = {
        ...defaultIosPushPreference,
        registration: "registered",
      };
      const unregister = vi.fn(async () => "removed" as const);
      const alerts = createDirectIosPushRegistration({
        load: async () => saved,
        save: async (_id, change) => (saved = change(saved)),
        connection: () => "ready",
        unregister,
        register: async () => ({}),
        readNativeRegistration: async () => "unavailable",
        syncRelay: async () => {},
        report: () => {},
        now: () => 0,
      });
      mocks.stopAlerts.mockImplementationOnce(async (ids, options) => {
        for (const id of ids) await alerts.disable(id, { ...options, label: target.label });
      });
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map([[environmentId, { target, enabled: true, profile: Option.none() }]]));
      const removeRelayEnvironments = SubscriptionRef.set(entries, new Map()).pipe(
        Effect.tap(() =>
          Effect.sync(() =>
            expect(saved).toMatchObject({ state: "revoke-needed", label: target.label }),
          ),
        ),
      );
      const layer = Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
        entries,
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        removeRelayEnvironments: () => removeRelayEnvironments,
      });
      yield* removeCloudEnvironmentsEffect("old-account").pipe(Effect.provide(layer));
      expect((yield* SubscriptionRef.get(entries)).size).toBe(0);
      expect(unregister).not.toHaveBeenCalled();
    }),
);
