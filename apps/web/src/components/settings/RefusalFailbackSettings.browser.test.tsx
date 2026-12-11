import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const envId = EnvironmentId.make("env-1");
const claudeInstance = ProviderInstanceId.make("claudeAgent");
const codexInstance = ProviderInstanceId.make("codex");

const testProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: claudeInstance,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-11T00:00:00.000Z",
    models: [
      { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: codexInstance,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-11T00:00:00.000Z",
    models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
];

const { state, updateSettings } = vi.hoisted(() => ({
  state: {
    settings: null as UnifiedSettings | null,
  },
  updateSettings: vi.fn(),
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "environment", environmentId: envId, members: [] },
    target: { environmentId: envId, projectId: null, settings: state.settings },
    targets: [{ environmentId: envId, projectId: null, settings: state.settings }],
    connectedEnvironments: [
      {
        environmentId: envId,
        label: "Local",
        serverConfig: {
          settings: state.settings,
          environment: { platform: "linux", capabilities: {} },
        },
      },
    ],
  })) as never,
  useOptionalSettingsScope: (() => ({
    scope: { kind: "environment", environmentId: envId, members: [] },
    target: { environmentId: envId, projectId: null, settings: state.settings },
    targets: [{ environmentId: envId, projectId: null, settings: state.settings }],
    connectedEnvironments: [
      {
        environmentId: envId,
        label: "Local",
        serverConfig: {
          settings: state.settings,
          environment: { platform: "linux", capabilities: {} },
        },
      },
    ],
  })) as never,
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: (() => false) as never,
  useScopedSettingSource: (() => "environment") as never,
  useScopedSettingsWriteAllowed: (() => true) as never,
  useUpdateScopedSettings: (() => updateSettings) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: envId,
        label: "Local",
        serverConfig: {
          settings: state.settings,
          environment: { platform: "linux", capabilities: {} },
        },
      },
    ],
  })) as never,
  useEnvironmentProviders: (() => new Map([[envId, testProviders]])) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: (() => new Set([envId])) as never,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
}));

vi.mock(import("./useScopedModelAvailability"), () => ({
  useScopedModelDisabledReason: () => () => null,
}));

import { RefusalFailbackSettings } from "./RefusalFailbackSettings";

function setup(overrides?: Partial<UnifiedSettings["refusalFailback"]>) {
  updateSettings.mockReset();
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    refusalFailback: {
      enabled: false,
      target: null,
      ...overrides,
    },
  };
}

it("defaults off with the safety-policy disclosure and toggles refusalFailback", async () => {
  setup();
  await using _screen = await render(<RefusalFailbackSettings />);

  await expect
    .element(page.getByText(/The failback model applies its own safety policy\./))
    .toBeVisible();
  const toggle = page.getByRole("switch", { name: "Refusal failback" });
  await expect.element(toggle).not.toBeChecked();
  await expect.element(page.getByText("Failback target")).not.toBeInTheDocument();

  await userEvent.click(toggle);
  expect(updateSettings).toHaveBeenCalledWith({
    refusalFailback: { enabled: true, target: null },
  });
});

it("shows the target picker and clear control when enabled with a target", async () => {
  setup({
    enabled: true,
    target: { instanceId: codexInstance, model: "gpt-6-astra" },
  });
  await using _screen = await render(<RefusalFailbackSettings />);

  await expect.element(page.getByRole("switch", { name: "Refusal failback" })).toBeChecked();
  await expect.element(page.getByText("Failback target")).toBeVisible();
  const clearButton = page.getByRole("button", { name: "Clear failback target" });
  await expect.element(clearButton).toBeVisible();

  await userEvent.click(clearButton);
  expect(updateSettings).toHaveBeenCalledWith({
    refusalFailback: { enabled: true, target: null },
  });
});
