import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "@effect/vitest";

import {
  projectOrchestrationEnabled,
  isProjectOrchestrator,
  createProjectOrchestratorEnvironmentIdsAtom,
  withoutProjectOrchestratorThreads,
} from "./projectOrchestration.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

function serverConfig(capable: boolean, enabled: boolean): ServerConfig {
  return {
    environment: { environmentId: ENV_A, capabilities: { projectOrchestration: capable } },
    settings: { projectOrchestrationEnabled: enabled },
  } as unknown as ServerConfig;
}

it("recognizes only the enabled environment's own Orchestrator and hides it on older servers", () => {
  const current = serverConfig(true, true);
  const id = projectOrchestratorThreadId(ENV_A);
  expect(projectOrchestrationEnabled(null)).toBe(false);
  expect(
    projectOrchestrationEnabled({ ...current, environment: serverConfig(false, true).environment }),
  ).toBe(false);
  expect(isProjectOrchestrator(current, id)).toBe(true);
  expect(isProjectOrchestrator(current, null)).toBe(false);
  expect(
    isProjectOrchestrator(current, projectOrchestratorThreadId(EnvironmentId.make("other"))),
  ).toBe(false);
  expect(
    isProjectOrchestrator(
      { ...current, settings: { ...current.settings, projectOrchestrationEnabled: false } },
      id,
    ),
  ).toBe(false);
});

describe("createProjectOrchestratorEnvironmentIdsAtom", () => {
  it("lists connected machines with the beta on that this session may open", () => {
    const registry = AtomRegistry.make();
    const connected = Atom.make<ReadonlyArray<EnvironmentId>>([ENV_A, ENV_B]);
    const configs = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map());
    const mayOpenA = Atom.make(true);
    const mayOpenB = Atom.make(true);
    const listedAtom = createProjectOrchestratorEnvironmentIdsAtom({
      connectedEnvironmentIdsAtom: connected,
      configsAtom: configs,
      openPermissionAtom: (id) => (id === ENV_A ? mayOpenA : mayOpenB),
    });

    // Nothing is listed before a machine's config says the beta is on.
    expect(registry.get(listedAtom)).toEqual([]);

    registry.set(
      configs,
      new Map([
        [ENV_A, serverConfig(true, true)],
        // Off in Labs, and a setting left on by a machine that no longer offers the beta.
        [ENV_B, serverConfig(true, false)],
      ]),
    );
    const listed = registry.get(listedAtom);
    expect(listed).toEqual([ENV_A]);

    registry.set(
      configs,
      new Map([
        [ENV_A, serverConfig(true, true)],
        [ENV_B, serverConfig(false, true)],
      ]),
    );
    // An unrelated config push keeps the list, which every thread list reads.
    expect(registry.get(listedAtom)).toBe(listed);

    registry.set(
      configs,
      new Map([
        [ENV_A, serverConfig(true, true)],
        [ENV_B, serverConfig(true, true)],
      ]),
    );
    expect(registry.get(listedAtom)).toEqual([ENV_A, ENV_B]);

    // A session that may not operate the machine, and a machine that dropped off.
    registry.set(mayOpenB, false);
    expect(registry.get(listedAtom)).toEqual([ENV_A]);
    registry.set(connected, []);
    expect(registry.get(listedAtom)).toEqual([]);
  });
});

describe("withoutProjectOrchestratorThreads", () => {
  const thread = (environmentId: EnvironmentId, id: ThreadId, title: string) => ({
    environmentId,
    id,
    title,
  });
  const orchestratorA = thread(ENV_A, projectOrchestratorThreadId(ENV_A), "Renamed by the user");
  const orchestratorB = thread(ENV_B, projectOrchestratorThreadId(ENV_B), "Orchestrator");
  const lookalike = thread(ENV_A, ThreadId.make("thread-1"), "Orchestrator");
  const threads = [orchestratorA, lookalike, orchestratorB];

  it("leaves out a listed machine's Orchestrator thread by id, whatever the titles say", () => {
    expect(withoutProjectOrchestratorThreads(threads, [ENV_A])).toEqual([lookalike, orchestratorB]);
    expect(withoutProjectOrchestratorThreads(threads, [ENV_A, ENV_B])).toEqual([lookalike]);
  });

  it("keeps every thread, and the same array, when no machine lists Orchestrator", () => {
    expect(withoutProjectOrchestratorThreads(threads, [])).toBe(threads);
    const others = [lookalike];
    expect(withoutProjectOrchestratorThreads(others, [ENV_A, ENV_B])).toBe(others);
  });
});
