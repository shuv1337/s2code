import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import type { IosPushPreferences } from "../../persistence/ios-push-preferences";
import {
  iosPushAuthorizationOwner,
  outgoingIosPushAuthorization,
  outgoingIosPushPreferences,
} from "./directIosPushOwner";
import { defaultIosPushPreference } from "./directIosPushRegistration";

const relayOwner = { accountId: "a", sessionId: AuthSessionId.make("host-session-a") };
const lanOwner = { accountId: null, sessionId: AuthSessionId.make("host-session-lan") };
const relay = {
  _tag: "Dpop",
  accessToken: `${Buffer.from(JSON.stringify({ v: 1, kind: "session", sid: relayOwner.sessionId })).toString("base64url")}.sig`,
  expiresAtEpochMs: 1234,
  relayAccountId: "a",
} as const;

it("finds the prior relay owner of an offline hybrid host on both warm and cold switches, preserving LAN alerts", () => {
  const preferences: IosPushPreferences = {
    hybrid: { ...defaultIosPushPreference, owners: [relayOwner] },
    lan: { ...defaultIosPushPreference, owners: [lanOwner] },
    incoming: {
      ...defaultIosPushPreference,
      owners: [{ accountId: "b", sessionId: AuthSessionId.make("host-session-b") }],
    },
  };
  expect(
    outgoingIosPushPreferences(preferences, (accountId) => accountId === "a").map(({ id }) => id),
  ).toEqual([EnvironmentId.make("hybrid")]);
  expect(
    outgoingIosPushPreferences(preferences, (accountId) => accountId !== "b").map(({ id }) => id),
  ).toEqual([EnvironmentId.make("hybrid")]);
});

it("marks departures that leave a confirmed owner holding the enrollment", () => {
  const preferences: IosPushPreferences = {
    hybrid: {
      ...defaultIosPushPreference,
      owners: [lanOwner, relayOwner],
      tentativeOwners: [relayOwner],
    },
    unconfirmed: {
      ...defaultIosPushPreference,
      owners: [relayOwner],
      tentativeOwners: [relayOwner],
    },
    confirmed: {
      ...defaultIosPushPreference,
      owners: [relayOwner, lanOwner],
      tentativeOwners: [lanOwner],
    },
    removing: {
      state: "pending-unregister",
      installationId: "phone",
      owners: [lanOwner, relayOwner],
    },
    legacyRelayFirst: {
      ...defaultIosPushPreference,
      registration: "registered",
      owners: [relayOwner, lanOwner],
    },
    legacyLanFirst: {
      ...defaultIosPushPreference,
      registration: "registered",
      owners: [lanOwner, relayOwner],
    },
    legacyNew: { ...defaultIosPushPreference, owners: [lanOwner, relayOwner] },
  };
  expect(
    outgoingIosPushPreferences(preferences, (accountId) => accountId === "a").map(
      ({ id, owners, retainsConfirmedOwner }) => [id, owners, retainsConfirmedOwner],
    ),
  ).toEqual([
    ["hybrid", [relayOwner], true],
    ["unconfirmed", [relayOwner], false],
    ["confirmed", [relayOwner], false],
    ["removing", [relayOwner], false],
    ["legacyRelayFirst", [relayOwner], false],
    ["legacyLanFirst", [relayOwner], true],
    ["legacyNew", [relayOwner], false],
  ]);
});

it("pins the prepared DELETE to the recorded relay account and host session", () => {
  expect(iosPushAuthorizationOwner(relay)).toEqual(relayOwner);
  expect(outgoingIosPushAuthorization(relay, [relayOwner])).toBe(true);
  expect(outgoingIosPushAuthorization({ ...relay, relayAccountId: "b" }, [relayOwner])).toBe(false);
  expect(
    outgoingIosPushAuthorization(relay, [
      { ...relayOwner, sessionId: AuthSessionId.make("different-session") },
    ]),
  ).toBe(false);
  expect(
    outgoingIosPushAuthorization({ _tag: "Bearer", token: relay.accessToken }, [relayOwner]),
  ).toBe(false);
});
