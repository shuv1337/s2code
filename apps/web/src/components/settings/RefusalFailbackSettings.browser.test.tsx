import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const envId = EnvironmentId.make("env-1");
const env2Id = EnvironmentId.make("env-2");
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

interface MockEnvTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: UnifiedSettings;
}

const { state, updateSettings } = vi.hoisted(() => ({
  state: {
    scopeKind: "environment" as "environment" | "all",
    settings: null as UnifiedSettings | null,
    targets: [] as ReadonlyArray<MockEnvTarget>,
  },
  updateSettings: vi.fn(),
}));

function buildScopeValue() {
  const connectedEnvironments = state.targets.map((entry) => ({
    environmentId: entry.environmentId,
    label: entry.label,
    serverConfig: {
      settings: entry.settings,
      environment: { platform: "linux", capabilities: {} },
    },
  }));
  const targets = state.targets.map((entry) => ({
    environmentId: entry.environmentId,
    label: entry.label,
    projectId: null,
    settings: entry.settings,
  }));
  return {
    scope:
      state.scopeKind === "all"
        ? {
            kind: "all",
            environmentIds: state.targets.map((entry) => entry.environmentId),
            members: [],
          }
        : { kind: "environment", environmentId: envId, members: [] },
    target: targets[0] ?? null,
    targets,
    connectedEnvironments,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => buildScopeValue()) as never,
  useOptionalSettingsScope: (() => buildScopeValue()) as never,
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
    environments: state.targets.map((entry) => ({
      environmentId: entry.environmentId,
      label: entry.label,
      serverConfig: {
        settings: entry.settings,
        environment: { platform: "linux", capabilities: {} },
      },
    })),
  })) as never,
  useEnvironmentProviders: (() =>
    new Map(state.targets.map((entry) => [entry.environmentId, testProviders]))) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: (() =>
    new Set(state.targets.map((entry) => entry.environmentId))) as never,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
}));

vi.mock(import("./useScopedModelAvailability"), () => ({
  useScopedModelDisabledReason: () => () => null,
}));

import { RefusalFailbackSettings } from "./RefusalFailbackSettings";

function makeSettings(overrides?: Partial<UnifiedSettings["refusalFailback"]>): UnifiedSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    refusalFailback: {
      enabled: false,
      target: null,
      enabledAt: null,
      ...overrides,
    },
  };
}

function setup(overrides?: Partial<UnifiedSettings["refusalFailback"]>) {
  updateSettings.mockReset();
  const settings = makeSettings(overrides);
  state.scopeKind = "environment";
  state.settings = settings;
  state.targets = [{ environmentId: envId, label: "Local", settings }];
}

function setupAllEnvironments(
  first: Partial<UnifiedSettings["refusalFailback"]>,
  second: Partial<UnifiedSettings["refusalFailback"]>,
) {
  updateSettings.mockReset();
  const firstSettings = makeSettings(first);
  const secondSettings = makeSettings(second);
  state.scopeKind = "all";
  state.settings = firstSettings;
  state.targets = [
    { environmentId: envId, label: "Local", settings: firstSettings },
    { environmentId: env2Id, label: "Remote", settings: secondSettings },
  ];
}

it("defaults off with the failback description and toggles refusalFailback", async () => {
  setup();
  await using _screen = await render(<RefusalFailbackSettings />);

  await expect
    .element(
      page.getByText(
        /unmodified message, its attachments, and prior conversation context once to another provider or model\. The thread stays on the failback model afterwards\./,
      ),
    )
    .toBeVisible();
  const toggle = page.getByRole("switch", { name: "Refusal failback" });
  await expect.element(toggle).not.toBeChecked();
  await expect.element(page.getByText("Failback target")).not.toBeInTheDocument();

  await userEvent.click(toggle);
  expect(updateSettings).toHaveBeenCalledWith({
    refusalFailback: { enabled: true },
  });
});

it("shows the target picker and clear control when enabled with a target", async () => {
  setup({
    enabled: true,
    target: { instanceId: codexInstance, model: "gpt-6-astra" },
    enabledAt: "2026-12-11T00:00:00.000Z",
  });
  await using _screen = await render(<RefusalFailbackSettings />);

  await expect.element(page.getByRole("switch", { name: "Refusal failback" })).toBeChecked();
  await expect.element(page.getByText("Failback target")).toBeVisible();
  const clearButton = page.getByRole("button", { name: "Clear failback target" });
  await expect.element(clearButton).toBeVisible();

  await userEvent.click(clearButton);
  expect(updateSettings).toHaveBeenCalledWith({
    refusalFailback: { target: null },
  });
});

it("sends only the changed field in All environments scope without overwriting the other field", async () => {
  setupAllEnvironments(
    {
      enabled: true,
      target: { instanceId: codexInstance, model: "gpt-6-astra" },
      enabledAt: "2026-12-11T00:00:00.000Z",
    },
    {
      enabled: false,
      target: { instanceId: claudeInstance, model: "claude-sonnet-5-5" },
      enabledAt: null,
    },
  );
  await using _screen = await render(<RefusalFailbackSettings />);

  const toggle = page.getByRole("switch", { name: "Refusal failback" });
  await userEvent.click(toggle);
  expect(updateSettings).toHaveBeenLastCalledWith({
    refusalFailback: { enabled: true },
  });

  const picker = page.getByRole("button", { name: "Failback target model" });
  await expect.element(picker).toHaveTextContent("Mixed");
  await userEvent.click(picker);
  await userEvent.click(page.getByRole("option", { name: /GPT-6 Astra/i }));
  expect(updateSettings).toHaveBeenLastCalledWith({
    refusalFailback: {
      target: { instanceId: codexInstance, model: "gpt-6-astra" },
    },
  });

  const clearButton = page.getByRole("button", { name: "Clear failback target" });
  await userEvent.click(clearButton);
  expect(updateSettings).toHaveBeenLastCalledWith({
    refusalFailback: { target: null },
  });
});
