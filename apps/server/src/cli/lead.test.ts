import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type {
  LeadBinding,
  LeadRef,
  LeadSupervisionSnapshot,
  LeadSupervisionStatus,
  SupervisionEdge,
} from "@t3tools/contracts/leadSupervision";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { PRODUCT_HOME_MARKER, PRODUCT_ID } from "@t3tools/shared/productIdentity";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { leadCommand } from "./lead.ts";
import { ThreadToolSessionConnector } from "./thread.ts";

const HOME = "env-home";
const iso = "2026-12-31T00:00:00.000Z";

const lead = (leadId: string): LeadRef => ({
  homeEnvironmentId: HOME as LeadRef["homeEnvironmentId"],
  leadId: leadId as LeadRef["leadId"],
});

const binding = (
  overrides: Partial<LeadBinding> & { readonly leadId?: string } = {},
): LeadBinding => {
  const { leadId = "lead:pm", ...rest } = overrides;
  return {
    lead: lead(leadId),
    role: "pm",
    target: {
      environmentId: HOME as LeadBinding["target"]["environmentId"],
      projectId: "project-a" as LeadBinding["target"]["projectId"],
      threadId: "thread-old" as LeadBinding["target"]["threadId"],
    },
    generation: 1 as LeadBinding["generation"],
    state: "active",
    boundAt: iso as LeadBinding["boundAt"],
    ...rest,
  };
};

const edge = (overrides: Partial<SupervisionEdge> = {}): SupervisionEdge => ({
  child: {
    kind: "worker",
    environmentId: HOME as never,
    projectId: "project-a" as never,
    threadId: "worker-1" as never,
  },
  parent: lead("lead:pm"),
  revision: 3 as SupervisionEdge["revision"],
  ownership: "adopted",
  changedAt: iso as SupervisionEdge["changedAt"],
  ...overrides,
});

const status = (
  input: {
    readonly bindings?: ReadonlyArray<LeadBinding>;
    readonly edges?: ReadonlyArray<SupervisionEdge>;
    readonly counts?: ReadonlyArray<{ readonly state: string; readonly count: number }>;
  } = {},
): LeadSupervisionStatus => {
  const byState = input.counts ?? [];
  return {
    environmentId: HOME as never,
    bindings: input.bindings ?? [],
    edges: input.edges ?? [],
    deliveryCounts: {
      total: byState.reduce((sum, entry) => sum + entry.count, 0),
      byState: byState.map((entry) => ({
        state: entry.state as never,
        count: entry.count as never,
      })),
    },
  };
};

const snapshot = (
  bindings: ReadonlyArray<LeadBinding> = [],
  edges: ReadonlyArray<SupervisionEdge> = [],
): LeadSupervisionSnapshot => ({ bindings, edges });

const commandResult = (command: Record<string, unknown>) => {
  const commandId = String(command.commandId);
  const type = command.type;
  if (type === "lead.bind") {
    const expected = command.expectedGeneration;
    const target = command.target as LeadBinding["target"];
    const role = command.role as LeadBinding["role"];
    return {
      commandId,
      replayed: false,
      binding: {
        lead: command.lead,
        role,
        target,
        generation: (typeof expected === "number" ? expected : 0) + 1,
        state: "active",
        boundAt: iso,
      },
      previousBinding: null,
    };
  }
  if (type === "supervision.reparent") {
    return {
      commandId,
      replayed: false,
      edge: {
        child: command.child,
        parent: command.parent,
        revision: Number(command.expectedRevision) + 1,
        ownership: command.ownership ?? "adopted",
        changedAt: iso,
      },
    };
  }
  if (type === "lead.retire") {
    return {
      commandId,
      replayed: false,
      binding: {
        lead: command.lead,
        role: "lead",
        target: {
          environmentId: HOME,
          projectId: "project-a",
          threadId: "thread-old",
        },
        generation: command.expectedGeneration,
        state: "retired",
        boundAt: iso,
        retiredAt: iso,
      },
      detachedChildren: [],
    };
  }
  return undefined;
};

type ToolResponder = (
  tool: string,
  input: Readonly<Record<string, unknown>>,
) => Record<string, unknown>;

const runCli = (args: ReadonlyArray<string>, respond: ToolResponder) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-lead-cli-" });
    yield* fs.writeFileString(path.join(baseDir, PRODUCT_HOME_MARKER), `${PRODUCT_ID}\n`);
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    const linesBefore = (yield* TestConsole.logLines).length;
    const error = yield* Command.runWith(leadCommand, { version: "0.0.0" })([
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed({
          call: (tool, input) => {
            calls.push(input);
            return Effect.succeed({
              structuredContent: respond(tool, input as Readonly<Record<string, unknown>>),
            });
          },
        }),
      ),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    const stdout = (yield* TestConsole.logLines).slice(linesBefore).map(String).join("\n");
    return { error, calls, stdout };
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

const responding = (
  currentStatus: LeadSupervisionStatus,
  overrides?: {
    readonly onSnapshot?: LeadSupervisionSnapshot;
    readonly seen?: Array<Readonly<Record<string, unknown>>>;
  },
): ToolResponder => {
  return (tool, input) => {
    assert.strictEqual(tool, "t3_lead_supervision");
    if (input.status === true) return { status: currentStatus };
    if (input.command === undefined) {
      return {
        snapshot: overrides?.onSnapshot ?? snapshot(currentStatus.bindings, currentStatus.edges),
      };
    }
    overrides?.seen?.push(input.command as Readonly<Record<string, unknown>>);
    return { result: commandResult(input.command as Record<string, unknown>) };
  };
};

it.effect("status asks for status, prints delivery counts, and --json is stable", () =>
  Effect.gen(function* () {
    const current = status({
      bindings: [binding()],
      edges: [edge()],
      counts: [
        { state: "pending", count: 2 },
        { state: "acknowledged", count: 1 },
      ],
    });
    const json = yield* runCli(["status", "--json"], responding(current));
    assert.isUndefined(json.error);
    assert.deepStrictEqual(json.calls, [{ status: true }]);
    assert.deepStrictEqual(JSON.parse(json.stdout), current);

    const human = yield* runCli(["status"], responding(current));
    assert.isUndefined(human.error);
    assert.include(human.stdout, `Environment: ${HOME}`);
    assert.include(human.stdout, "lead:pm");
    assert.include(human.stdout, "Edges (1)");
    assert.include(human.stdout, "Deliveries: 3 (pending=2, acknowledged=1)");
    assert.notInclude(human.stdout, "payload");

    const listed = yield* runCli(["list", "--json"], responding(current));
    assert.isUndefined(listed.error);
    assert.deepStrictEqual(listed.calls, [{}]);
    assert.deepStrictEqual(JSON.parse(listed.stdout), snapshot([binding()], [edge()]));
  }),
);

it.effect("bind fills initial and retired CAS generations and refuses an active binding", () =>
  Effect.gen(function* () {
    const seen: Array<Readonly<Record<string, unknown>>> = [];
    const initial = yield* runCli(
      [
        "bind",
        "--lead",
        "lead:pm",
        "--role",
        "pm",
        "--thread",
        "thread-new",
        "--project",
        "project-a",
        "--json",
      ],
      responding(status(), { seen }),
    );
    assert.isUndefined(initial.error, initial.error?.message);
    assert.deepStrictEqual(seen[0], {
      type: "lead.bind",
      lead: { homeEnvironmentId: HOME, leadId: "lead:pm" },
      role: "pm",
      expectedGeneration: null,
      expectedThread: null,
      target: { environmentId: HOME, projectId: "project-a", threadId: "thread-new" },
      commandId: seen[0]?.commandId,
    });
    assert.strictEqual(JSON.parse(initial.stdout).binding.generation, 1);

    const initialHuman = yield* runCli(
      [
        "bind",
        "--lead",
        "lead:pm",
        "--role",
        "pm",
        "--thread",
        "thread-new",
        "--project",
        "project-a",
      ],
      responding(status(), { seen }),
    );
    assert.isUndefined(initialHuman.error, initialHuman.error?.message);
    assert.include(initialHuman.stdout, "Bound lead:pm");

    const retired = binding({
      generation: 2 as never,
      state: "retired",
      retiredAt: iso as never,
    });
    const rebound = yield* runCli(
      [
        "bind",
        "--lead",
        "lead:pm",
        "--role",
        "pm",
        "--thread",
        "thread-new",
        "--project",
        "project-a",
      ],
      responding(status({ bindings: [retired] }), { seen }),
    );
    assert.isUndefined(rebound.error, rebound.error?.message);
    assert.strictEqual(seen[2]?.expectedGeneration, 2);
    assert.include(rebound.stdout, "Rebound lead:pm");
    assert.notInclude(rebound.stdout, "Bound lead:pm");

    const active = yield* runCli(
      [
        "bind",
        "--lead",
        "lead:pm",
        "--role",
        "pm",
        "--thread",
        "thread-new",
        "--project",
        "project-a",
      ],
      responding(status({ bindings: [binding()] }), { seen }),
    );
    assert.strictEqual(active.error?._tag, "ThreadUsageError");
    assert.include(active.error?.message ?? "", "lead rotate");
    assert.lengthOf(seen, 3);
  }),
);

it.effect("rotate fills active generation, expected thread, and inherited role", () =>
  Effect.gen(function* () {
    const active = binding({ generation: 4 as never });
    const seen: Array<Readonly<Record<string, unknown>>> = [];
    const rotated = yield* runCli(
      ["rotate", "--lead", "lead:pm", "--thread", "thread-new", "--project", "project-b", "--json"],
      responding(status({ bindings: [active] }), { seen }),
    );
    assert.isUndefined(rotated.error, rotated.error?.message);
    assert.strictEqual(seen[0]?.expectedGeneration, 4);
    assert.deepStrictEqual(seen[0]?.expectedThread, {
      environmentId: HOME,
      threadId: "thread-old",
    });
    assert.strictEqual(seen[0]?.role, "pm");
    assert.strictEqual(JSON.parse(rotated.stdout).binding.generation, 5);

    const explicit = yield* runCli(
      [
        "rotate",
        "--lead",
        "lead:pm",
        "--thread",
        "thread-new",
        "--project",
        "project-b",
        "--expected-generation",
        "3",
      ],
      responding(status({ bindings: [active] }), { seen }),
    );
    assert.isUndefined(explicit.error, explicit.error?.message);
    assert.strictEqual(seen[1]?.expectedGeneration, 3);

    const missing = yield* runCli(
      ["rotate", "--lead", "lead:pm", "--thread", "t", "--project", "p"],
      responding(status(), { seen }),
    );
    assert.strictEqual(missing.error?._tag, "ThreadUsageError");
    assert.include(missing.error?.message ?? "", "lead bind");
  }),
);

it.effect("retire fills the active generation and honors an explicit CAS flag", () =>
  Effect.gen(function* () {
    const active = binding({ generation: 5 as never });
    const seen: Array<Readonly<Record<string, unknown>>> = [];
    const retired = yield* runCli(
      ["retire", "--lead", "lead:pm", "--json"],
      responding(status({ bindings: [active] }), { seen }),
    );
    assert.isUndefined(retired.error, retired.error?.message);
    assert.deepStrictEqual(
      {
        type: seen[0]?.type,
        expectedGeneration: seen[0]?.expectedGeneration,
      },
      { type: "lead.retire", expectedGeneration: 5 },
    );
    assert.strictEqual(JSON.parse(retired.stdout).binding.state, "retired");

    const explicit = yield* runCli(
      ["retire", "--lead", "lead:pm", "--expected-generation", "4"],
      responding(status({ bindings: [active] }), { seen }),
    );
    assert.isUndefined(explicit.error, explicit.error?.message);
    assert.strictEqual(seen[1]?.expectedGeneration, 4);
    assert.include(explicit.stdout, "Retired lead:pm (env-home)");
  }),
);

it.effect("adopt and detach fill expected parent/revision and honor explicit revision", () =>
  Effect.gen(function* () {
    const currentEdge = edge();
    const seen: Array<Readonly<Record<string, unknown>>> = [];
    const adoptArgs = [
      "adopt",
      "--parent",
      "lead:other",
      "--thread",
      "worker-1",
      "--project",
      "project-a",
      "--json",
    ];
    const adopted = yield* runCli(
      adoptArgs,
      responding(status({ bindings: [binding({ leadId: "lead:other" })], edges: [currentEdge] }), {
        seen,
      }),
    );
    assert.isUndefined(adopted.error, adopted.error?.message);
    assert.strictEqual(seen[0]?.expectedParent !== null, true);
    assert.deepStrictEqual(seen[0]?.expectedParent, lead("lead:pm"));
    assert.strictEqual(seen[0]?.expectedRevision, 3);
    assert.deepStrictEqual(seen[0]?.parent, lead("lead:other"));

    const explicit = yield* runCli(
      [...adoptArgs, "--expected-revision", "1"],
      responding(status({ bindings: [binding({ leadId: "lead:other" })], edges: [currentEdge] }), {
        seen,
      }),
    );
    assert.isUndefined(explicit.error, explicit.error?.message);
    assert.strictEqual(seen[1]?.expectedRevision, 1);

    const fresh = yield* runCli(
      adoptArgs,
      responding(status({ bindings: [binding({ leadId: "lead:other" })] }), { seen }),
    );
    assert.isUndefined(fresh.error, fresh.error?.message);
    assert.strictEqual(seen[2]?.expectedParent, null);
    assert.strictEqual(seen[2]?.expectedRevision, 0);

    const detached = yield* runCli(
      ["detach", "--thread", "worker-1", "--project", "project-a", "--json"],
      responding(status({ bindings: [binding()], edges: [currentEdge] }), { seen }),
    );
    assert.isUndefined(detached.error, detached.error?.message);
    assert.deepStrictEqual(seen[3]?.expectedParent, lead("lead:pm"));
    assert.strictEqual(seen[3]?.expectedRevision, 3);
    assert.strictEqual(seen[3]?.parent, null);

    const missingEdge = yield* runCli(
      ["detach", "--thread", "worker-1", "--project", "project-a"],
      responding(status(), { seen }),
    );
    assert.strictEqual(missingEdge.error?._tag, "ThreadUsageError");
    assert.include(missingEdge.error?.message ?? "", "No supervision edge");

    const badWorker = yield* runCli(
      ["detach", "--thread", "worker-1"],
      responding(status(), { seen }),
    );
    assert.strictEqual(badWorker.error?._tag, "ThreadUsageError");
    assert.include(badWorker.error?.message ?? "", "--project");
  }),
);

it.effect("detach refuses already-detached tombstones and mismatched worker projects", () =>
  Effect.gen(function* () {
    const seen: Array<Readonly<Record<string, unknown>>> = [];
    const detachedEdge = edge({
      parent: null,
      previousParent: lead("lead:pm"),
      revision: 4 as never,
    });
    const alreadyDetached = yield* runCli(
      ["detach", "--thread", "worker-1", "--project", "project-a"],
      responding(status({ bindings: [binding()], edges: [detachedEdge] }), { seen }),
    );
    assert.strictEqual(alreadyDetached.error?._tag, "ThreadUsageError");
    assert.include(alreadyDetached.error?.message ?? "", "already detached");
    assert.lengthOf(seen, 0);

    const mismatchedProject = yield* runCli(
      ["detach", "--thread", "worker-1", "--project", "project-b"],
      responding(status({ bindings: [binding()], edges: [edge()] }), { seen }),
    );
    assert.strictEqual(mismatchedProject.error?._tag, "ThreadUsageError");
    assert.include(mismatchedProject.error?.message ?? "", "project-a");
    assert.include(mismatchedProject.error?.message ?? "", "project-b");
    assert.lengthOf(seen, 0);
  }),
);

it.effect("child-lead subjects reject --environment", () =>
  Effect.gen(function* () {
    const invalid = [
      ["adopt", "--parent", "lead:pm", "--child-lead", "lead:child", "--environment", "env-other"],
      ["detach", "--child-lead", "lead:child", "--environment", "env-other"],
    ] as const;
    for (const args of invalid) {
      const result = yield* runCli(args, () => {
        assert.fail("the server should not be called");
      });
      assert.strictEqual(result.error?._tag, "ThreadUsageError");
      assert.include(result.error?.message ?? "", "--environment");
      assert.include(result.error?.message ?? "", "--child-lead");
      assert.lengthOf(result.calls, 0);
    }
  }),
);
