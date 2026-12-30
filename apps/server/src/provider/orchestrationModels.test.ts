import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";

import { selectProjectModel } from "./orchestrationModels.ts";

const projectId = ProjectId.make("project:alpha");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const project: Project = {
  id: projectId,
  title: "Alpha",
  workspaceRoot: "/workspace/alpha",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
  deletedAt: null,
};

const makeProvider = (
  instanceId: ProviderInstanceId,
  driver: string,
  modelSlug: string,
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  checkedAt: "2026-08-01T00:00:00.000Z",
  auth: { status: "authenticated" },
  supportedRuntimeModes: ["approval-required", "full-access"],
  models: [
    {
      slug: modelSlug,
      name: modelSlug,
      isCustom: false,
      capabilities: null,
    },
  ],
  skills: [],
  slashCommands: [],
});

describe("selectProjectModel", () => {
  it("requires a supported mode within the assignment limit without changing the management default", () => {
    const selection = { instanceId: codexId, model: "gpt-5.4" };
    const input = {
      project,
      providers: [
        {
          ...makeProvider(codexId, "codex", selection.model),
          supportedRuntimeModes: ["auto"] as const,
        },
      ],
      capable: new Set([codexId]),
      settings: DEFAULT_SERVER_SETTINGS,
      now: Date.parse("2026-08-01T00:00:00.000Z"),
      explicit: selection,
    };
    expect(selectProjectModel(input)).toBeUndefined();
    expect(selectProjectModel({ ...input, runtimeMode: "auto-accept-edits" })).toBeUndefined();
    expect(selectProjectModel({ ...input, runtimeMode: "full-access" })).toEqual(selection);
    expect(
      selectProjectModel({ ...input, runtimeMode: "full-access", research: true }),
    ).toBeUndefined();
    const codexReadOnly = [makeProvider(codexId, "codex", selection.model)];
    expect(
      selectProjectModel({
        ...input,
        providers: codexReadOnly,
        runtimeMode: "full-access",
        research: true,
      }),
    ).toEqual(selection);
    const claudeSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    expect(
      selectProjectModel({
        ...input,
        providers: [makeProvider(claudeId, "claudeAgent", claudeSelection.model)],
        capable: new Set([claudeId]),
        explicit: claudeSelection,
        runtimeMode: "full-access",
        research: true,
      }),
    ).toEqual(claudeSelection);
    for (const driver of [
      "opencode",
      "githubCopilot",
      "cursor",
      "antigravity",
      "acpRegistry",
      "fx",
      "grok",
      "kiro",
      "pi",
      "muse",
    ]) {
      const providers = [makeProvider(codexId, driver, selection.model)];
      expect(
        selectProjectModel({ ...input, providers, runtimeMode: "full-access", research: true }),
        driver,
      ).toBeUndefined();
      expect(selectProjectModel({ ...input, providers, runtimeMode: "full-access" })).toEqual(
        selection,
      );
    }
  });

  it("skips a provider disabled for the project and picks a project-enabled provider", () => {
    const providers = [
      makeProvider(codexId, "codex", "gpt-5.4"),
      makeProvider(claudeId, "claudeAgent", "claude-sonnet-4-6"),
    ];
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [codexId]: { enabled: false },
          },
        },
      },
    };

    const selected = selectProjectModel({
      project,
      providers,
      runtimeMode: "approval-required",
      capable: new Set([codexId, claudeId]),
      settings,
      now: Date.parse("2026-08-01T00:00:00.000Z"),
    });

    expect(selected).toEqual({ instanceId: claudeId, model: "claude-sonnet-4-6" });
  });

  it("never substitutes another provider when an explicit selection is disabled for the project", () => {
    const providers = [
      makeProvider(codexId, "codex", "gpt-5.4"),
      makeProvider(claudeId, "claudeAgent", "claude-sonnet-4-6"),
    ];
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [codexId]: { enabled: false },
          },
        },
      },
    };

    const selected = selectProjectModel({
      project,
      providers,
      runtimeMode: "full-access",
      capable: new Set([codexId, claudeId]),
      settings,
      now: Date.parse("2026-08-01T00:00:00.000Z"),
      explicit: { instanceId: codexId, model: "gpt-5.4" },
    });

    expect(selected).toBeUndefined();
  });

  it("allows an Auto-only provider to step down from Full access but never raises a narrower mode", () => {
    const explicit = { instanceId: codexId, model: "fixture-model" };
    const input = {
      project,
      providers: [
        {
          ...makeProvider(codexId, "codex", explicit.model),
          supportedRuntimeModes: ["auto"] as const,
        },
      ],
      capable: new Set([codexId]),
      settings: DEFAULT_SERVER_SETTINGS,
      now: Date.parse("2026-08-01T00:00:00.000Z"),
      explicit,
    };
    expect(selectProjectModel({ ...input, runtimeMode: "full-access" })).toEqual(explicit);
    expect(selectProjectModel({ ...input, runtimeMode: "auto-accept-edits" })).toBeUndefined();
  });
});
