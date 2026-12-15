import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const TOOL_OUTPUT_STORAGE_CAP_PRESETS = [65_536, 16_384, 8_192] as const;

/** Bytes of one tool result's output kept in newly stored history. Null stores all of it. */
export const ToolOutputStorageCapBytes = Schema.NullOr(
  Schema.Literals(TOOL_OUTPUT_STORAGE_CAP_PRESETS),
);
export type ToolOutputStorageCapBytes = typeof ToolOutputStorageCapBytes.Type;

export const ToolOutputStorageSettingsFields = {
  toolOutputStorageCapBytes: ToolOutputStorageCapBytes.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
} as const;

export const ToolOutputStorageSettingsPatchFields = {
  toolOutputStorageCapBytes: Schema.optionalKey(ToolOutputStorageCapBytes),
} as const;
