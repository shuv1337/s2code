import { ProviderInstanceId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { composerModelAliasInput, composerModelAliasMenu } from "./modelAliasComposer";

it("hides the menu without enabled aliases, while sending a stored alias for server validation", () => {
  const modelAliases = [
    {
      name: "quick",
      candidates: [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" }],
    },
  ];
  expect(composerModelAliasMenu({ modelAliasesEnabled: false, modelAliases })).toBeNull();
  expect(composerModelAliasMenu({ modelAliasesEnabled: true, modelAliases: [] })).toBeNull();
  expect(composerModelAliasMenu({ modelAliasesEnabled: true, modelAliases })).toBe(modelAliases);
  expect(composerModelAliasInput("removed", "auto")).toEqual({ modelAlias: "removed" });
  expect(composerModelAliasInput("quick", "queue")).toEqual({ modelAlias: "quick" });
  expect(composerModelAliasInput("quick", "steer")).toEqual({});
  expect(composerModelAliasInput("quick", "restart")).toEqual({});
});
