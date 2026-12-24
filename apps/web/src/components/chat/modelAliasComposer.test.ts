import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import {
  activeComposerModelAlias,
  composerModelAliasForMode,
  composerModelAliasInput,
  composerModelAliasMenu,
} from "./modelAliasComposer";

const quick = {
  name: "quick",
  candidates: [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" }],
};
const modelAliases = [quick];

it.each([
  { name: "Labs is off", enabled: false, aliases: modelAliases, menu: null },
  { name: "the alias was deleted", enabled: true, aliases: [], menu: null },
  {
    name: "the alias was renamed while other aliases still exist",
    enabled: true,
    aliases: [
      { ...quick, name: "fast" },
      { ...quick, name: "deep" },
    ],
    menu: ["fast", "deep"],
  },
])("ignores a stored alias when $name", ({ enabled, aliases, menu }) => {
  const settings = { modelAliasesEnabled: enabled, modelAliases: aliases };
  expect(composerModelAliasMenu(settings)?.map(({ name }) => name) ?? null).toEqual(menu);
  expect(
    composerModelAliasInput(activeComposerModelAlias(settings, "quick", false), "auto"),
  ).toEqual({});
});

it("resolves an alias for starts and queues, while steering and restarting use the current provider", () => {
  const settings = { modelAliasesEnabled: true, modelAliases };
  expect(activeComposerModelAlias(null, "quick", false)).toBeUndefined();
  expect(activeComposerModelAlias(settings, "quick", true)).toBeUndefined();
  expect(activeComposerModelAlias(settings, "quick", false)).toBe("quick");
  expect(composerModelAliasInput("quick", "queue")).toEqual({ modelAlias: "quick" });
  expect(composerModelAliasInput("quick", "steer")).toEqual({});
  expect(composerModelAliasInput("quick", "restart")).toEqual({});
  expect(composerModelAliasForMode("quick", "steer", true)).toBe("quick");
});
