import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { IosPushInstallationId, IosPushTriggers } from "@t3tools/contracts/iosPush";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { MobileDatabase, type MobileDatabaseError } from "./mobile-database";

export const IosPushOwner = Schema.Struct({
  accountId: Schema.NullOr(Schema.NonEmptyString),
  sessionId: AuthSessionId,
});
export type IosPushOwner = typeof IosPushOwner.Type;

const record = {
  installationId: Schema.optionalKey(IosPushInstallationId),
  owners: Schema.optionalKey(Schema.Array(IosPushOwner)),
  label: Schema.optionalKey(Schema.String),
};
const IosPushPreference = Schema.Union([
  Schema.Struct({
    ...record,
    state: Schema.Literal("enabled"),
    triggers: IosPushTriggers,
    preview: Schema.Literals(["generic", "title"]),
    registration: Schema.Literals(["new", "registered", "rejected"]),
    intentAccountId: Schema.optionalKey(Schema.NonEmptyString),
    // Owners recorded before a PUT whose result is unknown; a subset of `owners`.
    tentativeOwners: Schema.optionalKey(Schema.Array(IosPushOwner)),
  }),
  Schema.Struct({
    ...record,
    state: Schema.Literals(["pending-unregister", "revoke-needed"]),
  }),
]);
export type IosPushPreference = typeof IosPushPreference.Type;
export type IosPushPreferences = Readonly<Record<string, IosPushPreference>>;
export type IosPushPreferenceChange = (
  current: IosPushPreference | undefined,
) => IosPushPreference | undefined;

const payloadSchema = Schema.fromJsonString(Schema.Record(EnvironmentId, IosPushPreference));
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeEntry = Schema.decodeUnknownOption(Schema.Tuple([EnvironmentId, IosPushPreference]));
const owners = Schema.NonEmptyArray(IosPushOwner);
const decodeOwner = Schema.decodeUnknownOption(
  Schema.Tuple([EnvironmentId, Schema.Struct({ owners, installationId: record.installationId })]),
);
const encode = Schema.encodeEffect(payloadSchema);

export class IosPushPreferencesStore extends Context.Service<
  IosPushPreferencesStore,
  {
    readonly load: Effect.Effect<IosPushPreferences, MobileDatabaseError | Schema.SchemaError>;
    readonly update: (
      id: EnvironmentId,
      change: IosPushPreferenceChange,
    ) => Effect.Effect<IosPushPreferences, MobileDatabaseError | Schema.SchemaError>;
  }
>()("@t3tools/mobile/persistence/ios-push-preferences/IosPushPreferencesStore") {}

export const layer = Layer.effect(
  IosPushPreferencesStore,
  Effect.gen(function* () {
    const database = yield* MobileDatabase;
    const commits = yield* Semaphore.make(1);
    const load = database.loadIosPushPreferencesJson.pipe(
      Effect.flatMap((payload) => (payload === null ? Effect.succeed({}) : decode(payload))),
      Effect.map((entries) =>
        Object.fromEntries(
          Object.entries(entries).flatMap((entry) =>
            Option.toArray(
              Option.orElse(decodeEntry(entry), () =>
                Option.map(
                  decodeOwner(entry),
                  ([id, value]) => [id, { ...value, state: "revoke-needed" }] as const,
                ),
              ),
            ).map(([id, preference]) => [
              id,
              preference.state === "enabled" &&
              preference.registration === "registered" &&
              !preference.owners?.length
                ? { ...preference, state: "revoke-needed" as const }
                : preference,
            ]),
          ),
        ),
      ),
    );
    return IosPushPreferencesStore.of({
      load,
      update: Effect.fn("IosPushPreferencesStore.update")((id, change) =>
        commits.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* load;
            const preference = change(current[id]);
            if (preference === current[id]) return current;
            const next = { ...current };
            if (preference) next[id] = preference;
            else delete next[id];
            yield* encode(next).pipe(Effect.flatMap(database.saveIosPushPreferencesJson));
            return next;
          }),
        ),
      ),
    });
  }),
);
