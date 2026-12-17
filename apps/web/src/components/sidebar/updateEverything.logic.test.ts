import {
  EnvironmentId,
  ProviderDriverKind,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectRestartingMachines,
  collectServerUpdateTargets,
  describeUpdateCapsule,
  describeUpdateEverything,
  prepareFleetUpdate,
  resolveRestoredRetry,
  runUpdateEverything,
  type UpdateEverythingMachine,
  type UpdateRunMachine,
  resolveFleetTargetVersion,
  finishMachineProviders,
  machineProviderFailure,
  resolveUpdateRunMachineStatus,
} from "./updateEverything.logic";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed"
            ? { desktopAppUpdate: true, desktopAppChannelSwitch: true }
            : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

// A desktop-mode server the desktop app cannot control, such as a WSL backend or an older app.
function withoutDesktopControl(base: UpdateEverythingMachine): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
      },
    },
  };
}

describe("resolveFleetTargetVersion", () => {
  it("moves servers to a newer release on this app's track only", () => {
    const offered = "0.1.14-nightly.20261201.5550";
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5564")).toBe(
      "0.1.14-nightly.20261201.5564",
    );
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5530")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, "0.1.15")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, null)).toBe(offered);
  });
});

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("nightly-service", "0.0.49-nightly.20261001.3", "boot-service"),
        machine("other-desktop", "0.0.49-nightly.20261001.3", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
        withoutDesktopControl(machine("wsl-backend", "0.0.40", "desktop-managed")),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["nightly-service", "on the nightly channel"],
      ["offline", "not connected"],
      ["never-connected", "still loading"],
      ["no-scope", "no permission"],
      ["busy", "already updating"],
      ["manual", "needs a manual update"],
      ["wsl-backend", "update S2Code on that machine"],
    ]);
  });

  it("says why a disconnected server was skipped when its connection says", () => {
    const replaced =
      "This address now runs a different S2Code install (b7a4, not 0359). Remove this connection and add it again.";
    const { skipped } = collectServerUpdateTargets(
      [
        machine("replaced", "0.0.40", "boot-service", {
          connected: false,
          serverConfig: null,
          connectionError: replaced,
        }),
        machine("silent", "0.0.40", "boot-service", { connected: false, connectionError: null }),
        machine("switched-off", "0.0.40", "boot-service", {
          connected: false,
          serverConfig: null,
          turnedOff: true,
        }),
      ],
      "0.0.50",
    );

    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["replaced", replaced],
      ["silent", "not connected"],
      ["switched-off", "turned off"],
    ]);
  });

  it("does not offer a Nightly build to a Stable desktop app, whose own feed has nothing newer", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [machine("stable-desktop", "0.1.9", "desktop-managed")],
      "0.1.10-nightly.20261116.4761",
    );

    expect(targets.map((target) => target.serverLabel)).toEqual([]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["stable-desktop", "on the stable channel"],
    ]);
  });

  it("skips servers whose policy refuses the update, with the policy's message", () => {
    const managed = (
      id: string,
      updates: { mode: "off" } | { mode: "auto"; allowNightly: false },
      selfUpdate: "boot-service" | "desktop-managed" = "boot-service",
    ) => {
      const base = machine(id, "0.0.40", selfUpdate);
      return {
        ...base,
        serverConfig: {
          ...base.serverConfig!,
          managedPolicy: { organization: "Example Corp", lockedSettings: [], limits: { updates } },
        },
      };
    };
    const machines = [
      managed("off", { mode: "off" }),
      managed("no-nightly", { mode: "auto", allowNightly: false }),
      // A desktop app updates from its own feed, whatever track this app is on.
      managed("desktop-no-nightly", { mode: "auto", allowNightly: false }, "desktop-managed"),
    ];

    expect(
      collectServerUpdateTargets(machines, "0.0.50").skipped.map((entry) => [
        entry.label,
        entry.reason,
      ]),
    ).toEqual([["off", "Example Corp manages S2Code updates."]]);
    expect(
      collectServerUpdateTargets(
        machines.map((entry) => ({
          ...entry,
          serverConfig: {
            ...entry.serverConfig,
            environment: {
              ...entry.serverConfig.environment,
              serverVersion: "0.0.49-nightly.20261027.1",
            },
          },
        })),
        "0.0.50-nightly.20261028.1",
      ).skipped.map((entry) => entry.label),
    ).toEqual(["off", "no-nightly"]);
  });
});

describe("collectRestartingMachines", () => {
  it("lists updated servers, and this app's servers only when it installs", () => {
    const withContinuation = (
      id: string,
      overrides: Partial<UpdateEverythingMachine> = {},
      enabled = false,
    ) => {
      const base = machine(id, "0.0.40", "boot-service", overrides);
      return {
        ...base,
        serverConfig: {
          environment: base.serverConfig!.environment,
          settings: { continueThreadsAfterServerUpdate: enabled },
        },
      };
    };
    const machines = [
      withContinuation("this-app", { hostedByThisApp: true }, true),
      withContinuation("alvin", {}, true),
      withContinuation("opted-out", {}, false),
      machine("old", "0.0.40", "boot-service"),
      withContinuation("providers-only"),
    ];
    const servers = ["alvin", "opted-out", "old"].map((id) => ({
      environmentId: EnvironmentId.make(id),
    }));

    expect(collectRestartingMachines(machines, servers, true)).toEqual([
      { environmentId: "this-app", continuesThreads: true },
      { environmentId: "alvin", continuesThreads: true },
      { environmentId: "opted-out", continuesThreads: false },
      { environmentId: "old", continuesThreads: false },
    ]);
    expect(
      collectRestartingMachines(machines, servers, false).map((entry) => entry.environmentId),
    ).toEqual(["alvin", "opted-out", "old"]);
  });
});

describe("prepareFleetUpdate", () => {
  const app = "0.1.14-nightly.20261201.5530";
  const offered = "0.1.14-nightly.20261201.5550";
  const downloaded = "0.1.14-nightly.20261201.5564";
  const machines = [machine("remote", "0.1.14-nightly.20261201.5500", "boot-service")];

  it.each([
    ["the feed moves before downloading", async () => downloaded, downloaded, downloaded],
    ["the offer has already downloaded", undefined, offered, offered],
  ] as const)("plans the fork fleet when %s", async (_case, download, local, target) => {
    const plan = await prepareFleetUpdate(machines, app, offered, download);
    expect(plan.localVersion).toBe(local);
    expect(plan.servers.map((server) => server.targetVersion)).toEqual([target]);
  });
});

describe("runUpdateEverything", () => {
  it("still updates remote machines when the local download fails", async () => {
    const running = "0.1.14-nightly.20261201.5530";
    const offered = "0.1.14-nightly.20261201.5550";
    const machines = [machine("remote", "0.1.14-nightly.20261201.5500", "boot-service")];
    const plan = await prepareFleetUpdate(machines, running, offered, async () => null);
    const result = await runUpdateEverything({
      updateProviders: async () => {},
      updateServers: async () => plan.servers.map((server) => server.targetVersion),
    });

    expect(plan.localVersion).toBeNull();
    expect(result.servers).toEqual([running]);
  });

  it("stages servers while providers install and updates each once its own stage settles", async () => {
    const calls: string[] = [];
    const [slow, fast] = [EnvironmentId.make("slow"), EnvironmentId.make("fast")];
    let finishProviders = () => {};
    let failSlowStage = () => {};
    const providers = new Promise<void>((resolve) => (finishProviders = resolve));
    const run = runUpdateEverything({
      updateProviders: () => {
        calls.push("providers");
        return providers.then(() => {
          calls.push("providers done");
        });
      },
      stageServers: () => {
        calls.push("stage");
        return new Map([
          [slow, new Promise((_, reject) => (failSlowStage = () => reject(new Error("failed"))))],
          [fast, Promise.resolve()],
        ]);
      },
      updateServers: (staged) => {
        calls.push("servers");
        return Promise.all(
          [slow, fast].map(async (id) => {
            await staged.get(id);
            calls.push(`server ${id}`);
            if (id === fast) failSlowStage();
          }),
        );
      },
    });
    finishProviders();
    await run;

    expect(calls).toEqual([
      "stage",
      "providers",
      "providers done",
      "servers",
      "server fast",
      "server slow",
    ]);
  });
});

describe("describeUpdateEverything", () => {
  it("gives each machine one row with its T3 Code and provider updates", () => {
    const id = EnvironmentId.make;
    const { rows } = describeUpdateEverything({
      localVersion: "1.1.0",
      localMachines: [
        { environmentId: id("local"), label: "Mainbook" },
        { environmentId: id("wsl"), label: "Mainbook WSL" },
      ],
      servers: [
        {
          environmentId: id("npm"),
          serverLabel: "bb-1",
          selfUpdate: "respawn",
          targetVersion: "1.1.0",
        },
      ],
      providerMachines: [
        {
          environmentId: id("npm"),
          label: "bb-1",
          candidates: [
            { driver: ProviderDriverKind.make("codex") },
            { driver: ProviderDriverKind.make("claudeAgent") },
          ],
        },
        {
          environmentId: id("local"),
          label: "Mainbook",
          candidates: [{ driver: ProviderDriverKind.make("codex") }],
        },
        {
          environmentId: id("manual"),
          label: "alvin",
          candidates: [{ driver: ProviderDriverKind.make("claudeAgent") }],
        },
      ],
      skipped: [
        { environmentId: id("manual"), label: "alvin", reason: "needs a manual update" },
        { environmentId: id("offline"), label: "TheoRoom", reason: "not connected" },
      ],
    });

    expect(
      rows.map(({ label, app, skipped, providers }) => [label, app, skipped, providers]),
    ).toEqual([
      ["Mainbook", "this-app", null, ["Codex"]],
      ["Mainbook WSL", "this-app", null, []],
      ["bb-1", "server", null, ["Codex", "Claude"]],
      ["alvin", null, "needs a manual update", ["Claude"]],
      ["TheoRoom", null, "not connected", []],
    ]);
  });
});

describe("describeUpdateCapsule", () => {
  it("retries a failed server update", () => {
    const failed = {
      machine: {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        updatesProviders: false,
        server: {
          environmentId: EnvironmentId.make("remote"),
          serverLabel: "remote",
          selfUpdate: "boot-service" as const,
          targetVersion: "0.1.3",
        },
        handedOffVersion: null,
        startedAt: 0,
        result: "failed" as const,
        failure: "offline",
        providerFailure: null,
      },
      status: "failed" as const,
      restoredRetry: null,
    };
    const run = { localVersion: null, phase: "servers" as const, restartAt: null, machines: [] };

    expect(describeUpdateCapsule(run, [failed], null, 0).action).toBe("retry");
  });
});

describe("resolveRestoredRetry", () => {
  // A row the relaunched app rebuilt from its saved handoff: no target, only the version.
  const restored = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    updatesProviders: false,
    server: null,
    handedOffVersion: "0.1.12",
    startedAt: 0,
    result: "failed",
    failure: "Not back after 32 minutes",
    providerFailure: null,
  });

  it("rebuilds the target from the server as it is now, so the capsule offers Retry", () => {
    const retry = resolveRestoredRetry(restored("remote"), [
      machine("other", "0.1.10", "boot-service"),
      machine("remote", "0.1.10", "boot-service"),
    ]);
    expect(retry).toEqual({
      environmentId: "remote",
      serverLabel: "remote",
      selfUpdate: "boot-service",
      installation: undefined,
      desktopAppUpdate: false,
      targetVersion: "0.1.12",
    });
    const run = { localVersion: null, phase: "servers" as const, restartAt: null, machines: [] };
    const view = { machine: restored("remote"), status: "failed" as const, restoredRetry: retry };
    expect(describeUpdateCapsule(run, [view], null, 0).action).toBe("retry");
    expect(describeUpdateCapsule(run, [{ ...view, restoredRetry: null }], null, 0).action).toBe(
      "dismiss",
    );
  });
});

it("settles provider-only rows independently and keeps pending server work visible", () => {
  const row: UpdateRunMachine = {
    environmentId: EnvironmentId.make("fast"),
    label: "Fast",
    updatesProviders: true,
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
  };
  expect(finishMachineProviders(row, null)).toMatchObject({
    result: "done",
    updatesProviders: false,
  });
  const failure = machineProviderFailure([
    { status: "failed", line: "offline" },
    { status: "updated", driver: ProviderDriverKind.make("codex"), message: null },
    { status: "interrupted" },
  ]);
  expect(machineProviderFailure([{ status: "interrupted" }])).toBe("Provider update interrupted");
  expect(finishMachineProviders(row, failure)).toMatchObject({
    result: "failed",
    failure: "offline",
  });
  const server = {
    environmentId: row.environmentId,
    serverLabel: row.label,
    selfUpdate: "boot-service" as const,
    desktopAppUpdate: false,
    targetVersion: "0.1.12",
  };
  const pending = finishMachineProviders({ ...row, server }, failure);
  expect(resolveUpdateRunMachineStatus(pending, "providers", { status: "idle" })).toBe("waiting");
  expect(pending).toMatchObject({
    result: null,
    updatesProviders: false,
    providerFailure: "offline",
    server,
  });
});
