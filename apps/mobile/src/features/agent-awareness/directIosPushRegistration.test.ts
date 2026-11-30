import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { IosPushPreference } from "../../persistence/mobile-preferences";
import { supportsDirectIosPush } from "./directIosPush";
import {
  createDirectIosPushRegistration,
  defaultIosPushPreference,
  type DirectIosPushStatus,
} from "./directIosPushRegistration";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const native = {
  token: "ab".repeat(32),
  topic: "dev.s2code.mobile",
  apsEnvironment: "sandbox",
} as const;
const installationId = "phone";

function setup(
  options: {
    readonly oldHost?: boolean;
    readonly nativeGate?: Promise<void>;
    readonly signingGate?: Promise<void>;
    readonly applyPut?: () => Promise<void>;
    readonly afterPut?: () => void;
    readonly applyDelete?: (id: EnvironmentId) => Promise<void>;
  } = {},
) {
  const preference = new Map<EnvironmentId, IosPushPreference>();
  const rows = new Map<string, unknown>();
  const requests: string[] = [];
  const reports = new Map<EnvironmentId, DirectIosPushStatus>();
  const nativeStarted = Promise.withResolvers<void>();
  const signingStarted = Promise.withResolvers<void>();
  const putStarted = Promise.withResolvers<void>();
  const firstDelete = new Map([home, work].map((id) => [id, Promise.withResolvers<void>()]));
  const cleared = Promise.withResolvers<void>();
  const controller = createDirectIosPushRegistration({
    load: async (id) => preference.get(id),
    save: async (id, change) => {
      const next = change(preference.get(id));
      if (next) preference.set(id, next);
      else preference.delete(id);
      return next;
    },
    connection: () =>
      supportsDirectIosPush({
        capabilities: {
          repositoryIdentity: false,
          iosPushV1: true,
          ...(!options.oldHost && { iosPushClaimsV1: true }),
        },
      })
        ? "ready"
        : "unsupported",
    readNativeRegistration: async () => {
      nativeStarted.resolve();
      await options.nativeGate;
      return native;
    },
    register: async (id, payload, begin) => {
      signingStarted.resolve();
      await options.signingGate;
      if (!begin()) return 0;
      requests.push(`PUT ${id}/${installationId}`);
      putStarted.resolve();
      await options.applyPut?.();
      rows.set(`${id}/${installationId}`, payload);
      options.afterPut?.();
      return 204;
    },
    unregister: async (id, canDispatch) => {
      if (!canDispatch()) return 0;
      requests.push(`DELETE ${id}/${installationId}`);
      firstDelete.get(id)?.resolve();
      await options.applyDelete?.(id);
      rows.delete(`${id}/${installationId}`);
      return 204;
    },
    report: (id, status) => {
      reports.set(id, status);
      if (id === home && status === "off") cleared.resolve();
    },
  });
  return {
    controller,
    preference,
    rows,
    requests,
    reports,
    nativeStarted: nativeStarted.promise,
    signingStarted: signingStarted.promise,
    putStarted: putStarted.promise,
    firstDelete,
    cleared: cleared.promise,
    enable: (id: EnvironmentId) => controller.update(id, () => defaultIosPushPreference),
  };
}

it("retries a lost 204 using the same installation and records one registration", async () => {
  let first = true;
  const fixture = setup({
    afterPut: () => {
      if (first) {
        first = false;
        throw new Error("Reply lost after applying PUT");
      }
    },
  });
  await fixture.enable(home);
  expect(fixture.preference.get(home)).toMatchObject({ registration: "new" });
  expect(fixture.rows.size).toBe(1);
  await fixture.controller.sync(home);
  expect(fixture.requests).toEqual(["PUT home/phone", "PUT home/phone"]);
  expect(fixture.rows.size).toBe(1);
  expect(fixture.preference.get(home)).toMatchObject({ registration: "registered" });
});

it.effect.each(["PUT", "DELETE"] as const)("finishes with DELETE when %s applies first", (first) =>
  Effect.gen(function* () {
    const put = Promise.withResolvers<void>();
    const remove = Promise.withResolvers<void>();
    const deleteApplied = Promise.withResolvers<void>();
    const fixture = setup({
      applyPut: () => put.promise,
      applyDelete: async () => {
        await remove.promise;
        deleteApplied.resolve();
      },
    });
    const enabling = fixture.enable(home);
    yield* Effect.promise(() => fixture.putStarted);
    const disabling = yield* fixture.controller.disable(home).pipe(Effect.forkChild);
    yield* Effect.promise(() => fixture.firstDelete.get(home)!.promise);
    if (first === "PUT") {
      put.resolve();
      yield* Effect.promise(() => enabling);
      remove.resolve();
    } else {
      remove.resolve();
      yield* Effect.promise(() => deleteApplied.promise);
      put.resolve();
      yield* Effect.promise(() => enabling);
    }
    expect(yield* Fiber.join(disabling)).toBe("off");
    expect(fixture.requests).toEqual(["PUT home/phone", "DELETE home/phone", "DELETE home/phone"]);
    expect(fixture.rows.size).toBe(0);
    expect(fixture.preference.has(home)).toBe(false);
    expect(fixture.reports.get(home)).toBe("off");
  }),
);

it("keeps an iosPushV1-only host on the relay path", async () => {
  const fixture = setup({ oldHost: true });
  await fixture.enable(home);
  expect(fixture.requests).toEqual([]);
  expect(fixture.reports.get(home)).toBe("unavailable");
});

it.effect(
  "starts outgoing DELETEs in parallel, caps waiting at ten seconds and clears on a late 204",
  () =>
    Effect.gen(function* () {
      const slow = Promise.withResolvers<void>();
      const fixture = setup({
        applyDelete: (id) => (id === home ? slow.promise : Promise.resolve()),
      });
      yield* Effect.promise(() => Promise.all([fixture.enable(home), fixture.enable(work)]));
      const teardown = yield* fixture.controller
        .disableMany([home, work].map((id) => [id, { discardCredentials: true, label: id }]))
        .pipe(Effect.forkChild);
      yield* Effect.promise(() =>
        Promise.all([...fixture.firstDelete.values()].map(({ promise }) => promise)),
      );
      yield* TestClock.adjust("9999 millis");
      expect(fixture.preference.get(home)).toMatchObject({ state: "pending-unregister" });
      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(teardown)).toEqual([
        Exit.succeed("revoke-needed"),
        Exit.succeed("off"),
      ]);
      expect(fixture.preference.get(home)).toEqual({ state: "revoke-needed", label: "home" });
      expect(fixture.preference.has(work)).toBe(false);
      slow.resolve();
      yield* Effect.promise(() => fixture.cleared);
      expect(fixture.preference.has(home)).toBe(false);
    }),
);

it.effect.each(["native token", "native proof"] as const)(
  "does not wait for a stuck %s read before teardown",
  (phase) =>
    Effect.gen(function* () {
      const gate = Promise.withResolvers<void>();
      const fixture = setup(
        phase === "native token" ? { nativeGate: gate.promise } : { signingGate: gate.promise },
      );
      const homeEnable = fixture.enable(home);
      const workEnable = fixture.enable(work);
      yield* Effect.promise(() =>
        phase === "native token" ? fixture.nativeStarted : fixture.signingStarted,
      );
      const teardown = yield* Effect.all(
        [
          fixture.controller.disable(home),
          fixture.controller.disable(work, { discardCredentials: true }),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const disabled = yield* Fiber.join(teardown);
      gate.resolve();
      yield* Effect.promise(() => Promise.all([homeEnable, workEnable]));
      expect(disabled.valueOrUndefined).toEqual(["off", "off"]);
      expect([...fixture.requests].sort()).toEqual(["DELETE home/phone", "DELETE work/phone"]);
      expect(fixture.preference.size).toBe(0);
    }),
);
