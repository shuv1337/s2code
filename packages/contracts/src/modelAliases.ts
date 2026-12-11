import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { IsoDateTime } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { isProviderDriverKind } from "./providerInstance.ts";

export const ModelAliasName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,31}$/));

const isModelAliasName = Schema.is(ModelAliasName);
export const ModelAliasPoolId = Schema.TemplateLiteral(["alias:", Schema.String]).check(
  Schema.makeFilter((value) => isModelAliasName(value.slice("alias:".length))),
);
const isModelAliasPoolId = Schema.is(ModelAliasPoolId);
// Keep the MCP output schema's existing string field for both kinds of pool ID.
export const CapabilityPoolId = TrimmedNonEmptyString.check(
  Schema.makeFilter((value) => isProviderDriverKind(value) || isModelAliasPoolId(value)),
);

const ModelAliasDescription = Schema.String.check(
  Schema.makeFilter((value) => !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value), {
    description: "a single line of plain text",
  }),
).pipe(Schema.decodeTo(Schema.Trimmed.check(Schema.isMaxLength(120)), SchemaTransformation.trim()));

const ModelAliases = Schema.Array(
  Schema.Struct({
    name: ModelAliasName,
    description: Schema.optionalKey(ModelAliasDescription),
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

const RefusalFailbackSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  target: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Server-stamped when enabled with a target; failures before this instant are never swept. */
  enabledAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

const RefusalFailbackSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  target: Schema.optionalKey(Schema.NullOr(ModelSelection)),
});

export const ModelAliasSettingsFields = {
  modelAliasesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  modelAliases: ModelAliases.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  refusalFailback: RefusalFailbackSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed({ enabled: false, target: null, enabledAt: null })),
  ),
};

export const ModelAliasSettingsPatchFields = {
  modelAliasesEnabled: Schema.optionalKey(Schema.Boolean),
  modelAliases: Schema.optionalKey(ModelAliases),
  refusalFailback: Schema.optionalKey(RefusalFailbackSettingsPatch),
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
