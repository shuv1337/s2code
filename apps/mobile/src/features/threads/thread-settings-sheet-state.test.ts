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

import type { ModelOption } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { modelOptionMemoryAtom } from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import {
  applySavedModelOptions,
  canSelectModelOption,
  existingThreadModelSelection,
  modelMatchesCatalogQuery,
  modelSelectionForPress,
} from "./thread-settings-sheet-state";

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

  it("restores remembered options immediately when pressing another model", () => {
    const remembered = [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ];
    rememberModelOptions("codex", "gpt-other", remembered);
    const pressed = modelOption("gpt-other");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pressed] };

    const next = modelSelectionForPress({
      pressed,
      pressedIsApplied: false,
      providerGroups: [group],
      restoreSelection: withRememberedModelOptions,
    });

    expect(next?.selection).toEqual({ ...pressed.selection, options: remembered });
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: next?.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual(
      remembered,
    );
    expect(next?.selection).toEqual(withRememberedModelOptions(pressed.selection));
  });

  it("keeps catalog defaults for scheduled-task picks even when options are remembered", () => {
    rememberModelOptions("codex", "gpt-other", [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ]);
    const pressed = modelOption("gpt-other");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pressed] };

    const next = modelSelectionForPress({
      pressed,
      pressedIsApplied: false,
      providerGroups: [group],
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
      canSelectModelOption(option, [
        { providerKey: "codex", providerLabel: "Codex", models: [{ ...option, isHidden: true }] },
      ]),
    ).toBe(false);
  });

  it("ignores presses on the already applied model", () => {
    const pressed = modelOption("gpt-current");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pressed] };

    expect(
      modelSelectionForPress({
        pressed,
        pressedIsApplied: true,
        providerGroups: [group],
        restoreSelection: withRememberedModelOptions,
      }),
    ).toBeNull();
  });

  it("cannot select a model that is unavailable, hidden, or removed from the catalog", () => {
    const option = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [option] };

    expect(canSelectModelOption(option, [group])).toBe(true);
    expect(canSelectModelOption(option, [])).toBe(false);
    expect(
      canSelectModelOption(option, [
        {
          ...group,
          models: [{ ...option, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
    expect(
      canSelectModelOption(option, [
        {
          ...group,
          models: [{ ...option, isHidden: true }],
        },
      ]),
    ).toBe(false);
    expect(
      modelSelectionForPress({
        pressed: option,
        pressedIsApplied: false,
        providerGroups: [],
      }),
    ).toBeNull();
  });
});
