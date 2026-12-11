import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ModelSelection } from "./modelSelection.ts";

export const ModelAliasName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,31}$/));

const ModelAliases = Schema.Array(
  Schema.Struct({
    name: ModelAliasName,
    candidates: Schema.Array(ModelSelection).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  }),
).check(
  Schema.isMaxLength(16),
  Schema.makeFilter(
    (aliases) =>
      new Set(aliases.map(({ name }) => name)).size === aliases.length ||
      "Model alias names must be unique.",
  ),
);

export const ModelAliasSettingsFields = {
  modelAliasesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  modelAliases: ModelAliases.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
};

export const ModelAliasSettingsPatchFields = {
  modelAliasesEnabled: Schema.optionalKey(Schema.Boolean),
  modelAliases: Schema.optionalKey(ModelAliases),
};

export const ModelRouting = Schema.Struct({
  alias: Schema.NullOr(ModelAliasName),
  rationale: Schema.String.check(Schema.isMaxLength(256)),
  at: Schema.DateTimeUtc,
});
export type ModelRouting = typeof ModelRouting.Type;

export const ModelRoutingJson = ModelRouting.mapFields((fields) => ({
  ...fields,
  at: Schema.DateTimeUtcFromString,
}));
