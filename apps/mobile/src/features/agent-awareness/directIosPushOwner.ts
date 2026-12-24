import type { PreparedHttpAuthorization } from "@t3tools/client-runtime/connection";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type {
  IosPushOwner,
  IosPushPreference,
  IosPushPreferences,
} from "../../persistence/ios-push-preferences";

const sessionClaims = Schema.decodeUnknownOption(
  Schema.StringFromBase64Url.pipe(
    Schema.decodeTo(
      Schema.fromJsonString(
        Schema.Struct({
          v: Schema.Literal(1),
          kind: Schema.Literal("session"),
          sid: AuthSessionId,
        }),
      ),
    ),
  ),
);

export function iosPushAuthorizationOwner(
  authorization: PreparedHttpAuthorization | null,
): IosPushOwner | null {
  if (!authorization) return null;
  const token = authorization._tag === "Dpop" ? authorization.accessToken : authorization.token;
  // This is only for local attribution. The host verifies the signed credential.
  const claims = Option.getOrNull(sessionClaims(token.split(".", 1)[0]));
  return claims
    ? {
        accountId: authorization._tag === "Dpop" ? (authorization.relayAccountId ?? null) : null,
        sessionId: claims.sid,
      }
    : null;
}

export function sameIosPushOwner(left: IosPushOwner, right: IosPushOwner): boolean {
  return left.accountId === right.accountId && left.sessionId === right.sessionId;
}

export function tentativeIosPushOwners(preference: IosPushPreference): readonly IosPushOwner[] {
  if (preference.state !== "enabled") return [];
  if (preference.tentativeOwners) return preference.tentativeOwners;
  // Records written before tentativeOwners existed: a 204 kept only its owner, and later
  // unconfirmed owners were appended after it. Without a 204 none was confirmed.
  const owners = preference.owners ?? [];
  return preference.registration === "registered" ? owners.slice(1) : owners;
}

export function outgoingIosPushPreferences(
  preferences: IosPushPreferences,
  leaves: (accountId: string) => boolean,
) {
  return Object.entries(preferences).flatMap(([id, preference]) => {
    if (preference.state === "revoke-needed") return [];
    const leaving = (owner: IosPushOwner) => owner.accountId !== null && leaves(owner.accountId);
    const owners = preference.owners?.filter(leaving) ?? [];
    const tentative = tentativeIosPushOwners(preference);
    const retainsConfirmedOwner =
      preference.state === "enabled" &&
      (preference.owners?.some(
        (owner) =>
          !leaving(owner) && !tentative.some((candidate) => sameIosPushOwner(candidate, owner)),
      ) ??
        false);
    const hasOutgoingIntent =
      preference.state === "enabled" &&
      !preference.owners?.length &&
      preference.intentAccountId !== undefined &&
      leaves(preference.intentAccountId);
    return owners.length || hasOutgoingIntent
      ? [{ id: EnvironmentId.make(id), preference, owners, retainsConfirmedOwner }]
      : [];
  });
}

export function outgoingIosPushAuthorization(
  authorization: PreparedHttpAuthorization | null,
  owners: readonly IosPushOwner[],
) {
  if (
    authorization?._tag !== "Dpop" ||
    !owners.some((owner) => owner.accountId === authorization.relayAccountId)
  ) {
    return false;
  }
  const owner = iosPushAuthorizationOwner(authorization);
  return owner !== null && owners.some((candidate) => sameIosPushOwner(candidate, owner));
}

export function disconnectIosPushTargets<T>(
  targets: readonly T[],
  disconnect: (targets: readonly T[]) => Promise<void>,
): Promise<void> {
  return targets.length === 0 ? Promise.resolve() : disconnect(targets);
}
