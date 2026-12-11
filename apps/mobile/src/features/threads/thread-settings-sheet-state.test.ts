import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerConfig,
} from "@t3tools/contracts";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";
import { findModelAlias } from "@t3tools/client-runtime/model-alias-picker";

import type { ModelOption } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { modelOptionMemoryAtom } from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import {
  applySavedModelOptions,
  existingThreadModelSelection,
  modelMatchesCatalogQuery,
  canCommitPendingModel,
  pendingModelAfterPress,
} from "./thread-settings-sheet-state";

it("invalidates a staged alias when it is removed or Labs is disabled", () => {
  const alias = { name: "fast", candidates: [modelOption("gpt-5").selection] };
  const settings = { modelAliasesEnabled: true, modelAliases: [alias] };
  expect(findModelAlias(settings, "fast")).toBe(alias);
  expect(findModelAlias({ ...settings, modelAliases: [] }, "fast")).toBeUndefined();
  expect(findModelAlias({ ...settings, modelAliasesEnabled: false }, "fast")).toBeUndefined();
});

function modelOption(
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> = [],
): ModelOption {
  return {
    key: `codex:${model}`,
    slug: model,
    label: model,
    subtitle: "",
    providerKey: "codex",
    providerLabel: "Codex",
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
          currentValue: "medium",
        },
        {
          id: "serviceTier",
          label: "Service Tier",
          type: "select",
          options: [
            { id: "default", label: "Standard", isDefault: true },
            { id: "priority", label: "Fast" },
          ],
          currentValue: "default",
        },
      ],
    },
    selection: {
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options,
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  appAtomRegistry.set(modelOptionMemoryAtom, {});
});

describe("thread settings sheet state", () => {
  it("finds a model whose name and query encode the same accent differently", () => {
    const model = { ...modelOption("cafe-pro"), label: "Caf\u00e9 Pro" };
    expect(modelMatchesCatalogQuery({ model, providerLabel: "Pi", query: "Cafe\u0301 Pro" })).toBe(
      true,
    );
  });

  it("previews remembered options before Save when switching models", () => {
    const remembered = [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ];
    rememberModelOptions("codex", "gpt-other", remembered);
    const pressed = modelOption("gpt-other");

    const pending = pendingModelAfterPress({
      current: modelOption("gpt-next"),
      pressed,
      pressedIsApplied: false,
      restoreSelection: withRememberedModelOptions,
    });

    expect(pending?.selection).toEqual({ ...pressed.selection, options: remembered });
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: pending?.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual(
      remembered,
    );
    expect(pending?.selection).toEqual(withRememberedModelOptions(pressed.selection));
  });

  it("keeps catalog defaults for scheduled-task picks even when options are remembered", () => {
    rememberModelOptions("codex", "gpt-other", [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ]);
    const pressed = modelOption("gpt-other");

    const next = pendingModelAfterPress({
      current: null,
      pressed,
      pressedIsApplied: false,
    });

    expect(next?.selection).toEqual(pressed.selection);
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: next?.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual([
      { id: "effort", value: "medium" },
      { id: "serviceTier", value: "default" },
    ]);
  });

  it("keeps an option edit on the saved pool member, not the member the sheet shows", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const spent = ProviderInstanceId.make("cursor_spent");
    const fresh = ProviderInstanceId.make("cursor_fresh");
    const model = {
      slug: "composer-max",
      name: "Composer Max",
      isCustom: false,
      capabilities: null,
    };
    const config = {
      providers: [spent, fresh].map((instanceId) => ({
        instanceId,
        driver: cursor,
        enabled: instanceId === fresh,
        installed: true,
        auth: { status: "authenticated" },
        models: [model],
      })),
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [spent]: {
            driver: cursor,
            enabled: false,
            disableOnUsageLimit: true,
            usageLimitDisabled: { at: "2026-11-02T00:00:00.000Z", message: "Usage limit reached." },
          },
          [fresh]: { driver: cursor, enabled: true, disableOnUsageLimit: true },
        },
      },
    } as unknown as ServerConfig;
    const saved = { instanceId: spent, model: model.slug };
    const options = [{ id: "effort", value: "high" }];

    const selection = existingThreadModelSelection(config, saved, null);
    expect(selection.shown).toEqual({ ...saved, instanceId: fresh });
    expect(selection.withOptions(options)).toEqual({ ...saved, options });
    expect(applySavedModelOptions(saved, options)).toEqual({ ...saved, options });
    expect(withRememberedModelOptions(saved)).toEqual({ ...saved, options });
    expect(withRememberedModelOptions(selection.shown)).toBe(selection.shown);
  });

  // regression: #16816 sync model favorites and visibility across clients
  it("cannot select a hidden model exposed only for visibility management", () => {
    const option = modelOption("gpt-next");
    expect(
      canCommitPendingModel(option, [
        { providerKey: "codex", providerLabel: "Codex", models: [{ ...option, isHidden: true }] },
      ]),
    ).toBe(false);
  });

  it("cannot save a staged model after sign-out removes it from the catalog", () => {
    const pending = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pending] };

    expect(canCommitPendingModel(pending, [group])).toBe(true);
    expect(canCommitPendingModel(pending, [])).toBe(false);
    expect(
      canCommitPendingModel(pending, [
        {
          ...group,
          models: [{ ...pending, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
  });
});
