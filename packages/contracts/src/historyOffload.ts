import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Off, the server writes no thread exports and runs no export work. */
const HistoryOffloadSettings = Schema.Struct({
  offload: Schema.Struct({
    enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));

export const HistoryOffloadSettingsFields = { history: HistoryOffloadSettings } as const;

export const HistoryOffloadSettingsPatchFields = {
  history: Schema.optionalKey(
    Schema.Struct({
      offload: Schema.optionalKey(Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) })),
    }),
  ),
} as const;
