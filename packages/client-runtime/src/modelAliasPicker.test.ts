import * as DateTime from "effect/DateTime";
import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  findModelAlias,
  threadModelRoutingLabel,
  visibleModelAliases,
} from "./modelAliasPicker.ts";

const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const settings = {
  modelAliasesEnabled: true,
  modelAliases: [
    { name: "deep", description: "Architecture review", candidates: [selection] },
    { name: "fast", candidates: [selection] },
  ],
};

describe("mobile model alias picker", () => {
  it("keeps the environment order and finds aliases by name or description", () => {
    expect(visibleModelAliases(settings)).toEqual(settings.modelAliases);
    expect(visibleModelAliases(settings, " REVIEW ")).toEqual([settings.modelAliases[0]]);
    expect(visibleModelAliases(settings, "FAST")).toEqual([settings.modelAliases[1]]);
  });

  it("does not offer aliases while Labs is off or confirm one removed while the sheet is open", () => {
    expect(visibleModelAliases({ ...settings, modelAliasesEnabled: false })).toEqual([]);
    expect(
      findModelAlias({ ...settings, modelAliases: settings.modelAliases.slice(1) }, "deep"),
    ).toBeUndefined();
  });

  it("labels the server's resolved model and hides the badge after a concrete send", () => {
    const modelRouting = { alias: "fast", rationale: "First choice.", at: DateTime.makeUnsafe(0) };
    expect(threadModelRoutingLabel({ modelSelection: selection, modelRouting })).toBe(
      "fast → gpt-5",
    );
    expect(threadModelRoutingLabel({ modelSelection: selection, modelRouting: null })).toBeNull();
  });
});
