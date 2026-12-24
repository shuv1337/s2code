import { ModelAliasName } from "@t3tools/contracts/modelAliases";
import { ServerSettingsPatch, type ServerSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const MAX_MODEL_ALIASES = 16;
export const MAX_ALIAS_CANDIDATES = 8;
export const MAX_ALIAS_DESCRIPTION = 120;

export type ModelAlias = ServerSettings["modelAliases"][number];

const isAliasName = Schema.is(ModelAliasName);
const decodeAliasPatch = Schema.decodeUnknownOption(
  Schema.Struct({ modelAliases: ServerSettingsPatch.fields.modelAliases }),
);

export function validateModelAlias(
  aliases: readonly ModelAlias[],
  originalName: string | null,
  draft: ModelAlias,
) {
  if (!isAliasName(draft.name)) return { error: "name" } as const;
  if (aliases.some(({ name }) => name === draft.name && name !== originalName))
    return { error: "duplicate" } as const;
  if (originalName !== null && !aliases.some(({ name }) => name === originalName))
    return { error: "missing" } as const;
  if (originalName === null && aliases.length >= MAX_MODEL_ALIASES)
    return { error: "limit" } as const;
  if (draft.candidates.length < 1 || draft.candidates.length > MAX_ALIAS_CANDIDATES)
    return { error: "candidates" } as const;

  const next =
    originalName === null
      ? [...aliases, draft]
      : aliases.map((entry) => (entry.name === originalName ? draft : entry));
  const decoded = decodeAliasPatch({ modelAliases: next });
  if (Option.isNone(decoded) || decoded.value.modelAliases === undefined)
    return { error: "description" } as const;
  return {
    aliases: decoded.value.modelAliases.map(({ description, ...entry }) =>
      description ? { ...entry, description } : entry,
    ),
  } as const;
}
