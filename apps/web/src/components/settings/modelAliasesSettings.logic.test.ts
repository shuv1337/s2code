import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { validateModelAlias } from "./modelAliasesSettings.logic";

const first = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const second = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" };
const quick = { name: "quick", candidates: [first, second] };

it("validates the edited alias against the name and description contracts", () => {
  expect(validateModelAlias([quick], null, quick)).toEqual({ error: "duplicate" });
  expect(validateModelAlias([quick], "quick", { ...quick, name: "Quick" })).toEqual({
    error: "name",
  });
  expect(
    validateModelAlias([quick], "quick", { ...quick, description: "line\u2028break" }),
  ).toEqual({ error: "description" });
  expect(validateModelAlias([quick], "quick", { ...quick, description: "x".repeat(121) })).toEqual({
    error: "description",
  });
  expect(
    validateModelAlias([quick], "quick", {
      ...quick,
      name: "fast",
      description: "  Keep the seat  ",
      candidates: [second, first],
    }),
  ).toEqual({
    aliases: [{ name: "fast", description: "Keep the seat", candidates: [second, first] }],
  });
});

it("rejects saving beyond the list limits but allows editing an alias at capacity", () => {
  const aliases = Array.from({ length: 16 }, (_, index) => ({ ...quick, name: `alias-${index}` }));
  expect(validateModelAlias(aliases, null, quick)).toEqual({ error: "limit" });
  expect(validateModelAlias(aliases, "alias-0", { ...quick, candidates: [] })).toEqual({
    error: "candidates",
  });
  expect(
    validateModelAlias(aliases, "alias-0", {
      ...quick,
      candidates: Array.from({ length: 9 }, () => first),
    }),
  ).toEqual({ error: "candidates" });
  expect(validateModelAlias(aliases, "alias-0", quick).aliases).toEqual([
    quick,
    ...aliases.slice(1),
  ]);
});
