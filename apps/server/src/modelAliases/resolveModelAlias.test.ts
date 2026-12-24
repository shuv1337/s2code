import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import { resolveModelAlias } from "./resolveModelAlias.ts";

const projectId = ProjectId.make("project:alias-routing");
const primary = { instanceId: ProviderInstanceId.make("codex_work"), model: "gpt-test" };
const backup = { instanceId: ProviderInstanceId.make("claude"), model: "haiku-test" };
const configuredBackup = { ...backup, options: [{ id: "effort", value: "low" }] };
const checkedAt = "2026-12-01T00:00:00.000Z";

const provider = (selection: typeof primary, driver: string): ServerProvider => ({
  instanceId: selection.instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const codex = provider(primary, "codex");
const claude = provider(backup, "claudeAgent");
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  modelAliasesEnabled: true,
  modelAliases: [{ name: "fast", candidates: [primary, backup] }],
  providerInstances: {
    [primary.instanceId]: { driver: codex.driver, enabled: true },
    [backup.instanceId]: { driver: claude.driver, enabled: true },
  },
};
const input = {
  alias: "fast",
  projectId,
  settings,
  providers: [claude, codex],
  now: Date.parse(checkedAt),
  seat: null,
  threadStart: true,
};

const spentPlan = { id: "primary", label: "Plan", kind: "session", usedPercent: 100 } as const;
const spentCredits = {
  id: "individual",
  label: "Credits",
  kind: "monthly",
  usedPercent: 100,
} as const;

describe("resolveModelAlias", () => {
  it("keeps the exact candidate's options on both turns when an earlier pool peer is spent", () => {
    const high = { ...primary, options: [{ id: "effort", value: "high" }] };
    const low = {
      ...high,
      instanceId: ProviderInstanceId.make("codex_spare"),
      options: [{ id: "effort", value: "low" }],
    };
    const pooled = { driver: codex.driver, enabled: true, disableOnUsageLimit: true };
    const request = {
      ...input,
      providers: [
        { ...codex, usageLimits: { checkedAt, windows: [spentPlan] } },
        provider(low, "codex"),
      ],
      settings: {
        ...settings,
        modelAliases: [{ name: "fast", candidates: [high, low] }],
        providerInstances: { [high.instanceId]: pooled, [low.instanceId]: pooled },
      },
    };

    const first = resolveModelAlias(request);
    expect(first).toMatchObject({ selection: low });
    if (!("selection" in first)) throw new Error(first.error);
    expect(resolveModelAlias({ ...request, seat: first.selection, threadStart: false })).toEqual({
      selection: low,
      rationale: "Kept on current seat.",
    });
  });

  it.each([
    {
      label: "uses alias order at thread start, even with a seat hint",
      input: { seat: backup },
      selection: primary,
    },
    {
      label: "skips an instance turned off at its usage limit",
      input: {
        settings: {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [primary.instanceId]: {
              driver: codex.driver,
              enabled: false,
              usageLimitDisabled: { at: checkedAt, message: "Usage limit reached." },
            },
          },
        },
      },
      selection: backup,
    },
    {
      label: "skips a spent plan even when the thread was on that seat",
      input: {
        providers: [{ ...codex, usageLimits: { checkedAt, windows: [spentPlan] } }, claude],
        seat: primary,
        threadStart: false,
      },
      selection: backup,
    },
    {
      label: "skips a credits-enabled plan only once the credit cap is also spent",
      input: {
        providers: [
          {
            ...codex,
            usageLimits: {
              checkedAt,
              creditsPastPlanLimits: true,
              windows: [spentPlan, spentCredits],
            },
          },
          claude,
        ],
      },
      selection: backup,
    },
    {
      label: "accepts credits-enabled models with room past their plan",
      input: {
        providers: [
          {
            ...codex,
            usageLimits: {
              checkedAt,
              creditsPastPlanLimits: true,
              windows: [spentPlan, { ...spentCredits, usedPercent: 30 }],
            },
          },
          claude,
        ],
      },
      selection: primary,
    },
    {
      label: "honors project-level provider disables",
      input: {
        settings: {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [primary.instanceId]: { enabled: false } } },
          },
        },
      },
      selection: backup,
    },
    {
      label: "skips a model the instance no longer offers",
      input: { providers: [{ ...codex, models: [] }, claude] },
      selection: backup,
    },
    {
      label: "keeps the current seat with the alias candidate's options on a follow-up",
      input: {
        seat: { ...backup, options: [{ id: "effort", value: "high" }] },
        threadStart: false,
        settings: {
          ...settings,
          modelAliases: [{ name: "fast", candidates: [primary, configuredBackup] }],
        },
      },
      selection: configuredBackup,
    },
  ] satisfies ReadonlyArray<{
    label: string;
    input: Partial<Parameters<typeof resolveModelAlias>[0]>;
    selection: typeof primary;
  }>)("$label", ({ input: overrides, selection }) => {
    expect(resolveModelAlias({ ...input, ...overrides })).toMatchObject({ selection });
  });

  it.each([
    { alias: "unknown", enabled: true, error: "No alias with that name is configured." },
    { alias: "fast", enabled: false, error: "Model aliases are off in Labs." },
  ])("rejects $alias with Labs enabled=$enabled", ({ alias, enabled, error }) => {
    expect(
      resolveModelAlias({
        ...input,
        alias,
        settings: { ...settings, modelAliasesEnabled: enabled },
      }),
    ).toEqual({ error });
  });

  it("reports each unavailable candidate without surfacing provider diagnostics", () => {
    expect(
      resolveModelAlias({
        ...input,
        providers: [{ ...codex, status: "error", message: "raw diagnostic" }],
      }),
    ).toEqual({
      error:
        "No candidate can run now: codex_work · gpt-test: is failing: status error; claude · haiku-test: is not configured.",
    });
  });
});
