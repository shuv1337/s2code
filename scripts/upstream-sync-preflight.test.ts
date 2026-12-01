import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe } from "vite-plus/test";

import { classifyPath, gate, unionCatalog } from "./upstream-sync-preflight.ts";

describe("sync bucket priority", () => {
  it.each([
    ["apps/mobile/src/i18n/translations/sv.json", "i18n catalogs (generated)"],
    ["apps/marketing/src/i18n/index.ts", "i18n catalogs (generated)"],
    ["packages/provider-cursor/package.json", "Lockfile / patches / binary"],
    ["apps/server/src/provider/agentContextBudget.json", "Agent context budget"],
    ["docs/internals/08_product-analytics.md", "Telemetry / privacy"],
    ["apps/server/src/mcp/McpToolExposure.test.ts", "Antigravity (#506)"],
    ["apps/server/src/mcp/McpHttpServer.test.ts", "MCP server / tools"],
    ["apps/web/src/components/Sidebar.test.tsx", "Web UI"],
    ["packages/client-runtime/src/authorization/remote.ts", "Providers / runtime / contracts"],
    ["packages/shared/src/threadLinks.test.ts", "Tests"],
    ["README.md", "Unclassified"],
  ])("classifies %s under %s", (path, bucket) => {
    expect(classifyPath(path).name).toBe(bucket);
  });
});

describe("catalog union", () => {
  it("takes upstream translations for changed English and preserves fork edits to unchanged keys", () => {
    const ancestor = { changed: ["Before", { name: "name" }], unchanged: "Shared" };
    const theirEnglish = {
      changed: ["After", { name: "name" }],
      unchanged: "Shared",
      upstream: "Upstream",
    };
    const ours = {
      changed: ["Avant", { name: "name" }],
      unchanged: "Fork traduction",
      fork: "Fork seul",
    };
    const theirs = {
      changed: ["Après", { name: "name" }],
      unchanged: "Autre traduction",
      upstream: "Amont seul",
    };

    expect(unionCatalog(ours, theirs, ancestor, theirEnglish)).toEqual({
      changed: ["Après", { name: "name" }],
      unchanged: "Fork traduction",
      fork: "Fork seul",
      upstream: "Amont seul",
    });
    expect(unionCatalog(theirs, ours, ancestor, { ...ancestor, fork: "Fork" })).toEqual({
      changed: ["Après", { name: "name" }],
      unchanged: "Autre traduction",
      fork: "Fork seul",
      upstream: "Amont seul",
    });
  });
});

const analyticsDoc = "docs/internals/08_product-analytics.md";
const ci = ".github/workflows/ci.yml";
const deploy = ".github/workflows/deploy-relay.yml";
const forkTest = "apps/server/src/fork.test.ts";
const requestUrl = "apps/server/src/requestUrl.ts";
const relay = "infra/relay/migrations/postgres";
const server = "apps/server/src/persistence";
const brand = "apps/mobile/src/i18n/translations/en.json";
const snapshot = (id: string, prevIds: ReadonlyArray<string>) => JSON.stringify({ id, prevIds });
const ciSource = "jobs:\n  ci:\n    runs-on: ubuntu-latest\n";
const deploySource = `name: Deploy relay\n${ciSource}`;

const fixture = Effect.fn("upstreamSyncTest.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-gate-" });
  const git = (args: ReadonlyArray<string>) =>
    spawner.string(
      ChildProcess.make("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root }),
    );
  const write = Effect.fn("upstreamSyncTest.write")(function* (file: string, source: string) {
    const full = path.join(root, file);
    yield* fs.makeDirectory(path.dirname(full), { recursive: true });
    yield* fs.writeFileString(full, source);
  });

  yield* git(["init", "--quiet"]);
  yield* git(["config", "user.name", "Sync fixture"]);
  yield* git(["config", "user.email", "fixture@example.invalid"]);
  yield* git(["config", "commit.gpgsign", "false"]);
  yield* write("README.md", "Common ancestor");
  yield* git(["add", "."]);
  yield* git(["commit", "--quiet", "-m", "Common ancestor"]);
  yield* git(["branch", "upstream"]);
  for (const [file, source] of Object.entries({
    [analyticsDoc]: "S2Code sends no background product analytics.",
    [ci]: ciSource,
    [deploy]: deploySource,
    [forkTest]: 'it("first", () => {});\nit.effect("second", () => {});\n',
    [requestUrl]: 'export const getPublicRequestUrl = () => "T3CODE_FORWARDED_PUBLIC_ORIGIN";\n',
    [brand]: '{"legacy": "Existing T3 Code copy", "normal": "S2Code"}\n',
    "infra/relay/src/persistence/schema.ts":
      'const row = { directIosPush: jsonb("direct_ios_push") };',
    "apps/server/src/environment/ServerEnvironment.ts":
      "const features = { iosPushClaimsV1: true };",
    "apps/mobile/src/features/agent-awareness/remoteRegistration.ts":
      'import { retryRelayRegistrationCleanup } from "./relayRegistrationCleanup";',
    "apps/mobile/src/features/agent-awareness/relayRegistrationCleanup.ts":
      "export const retryRelayRegistrationCleanup = () => {};",
    "apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts":
      'const session = { mcpToolExposure: "compact" };',
    "apps/server/src/mcp/McpToolExposure.ts": "export const COMPACT_EAGER_TOOLS = new Set();",
    [`${server}/Migrations.ts`]: "yield* runForkMigrations();",
    [`${server}/ForkMigrations.ts`]: "export const runForkMigrations = () => {};",
    [`${server}/Migrations/001_Initial.ts`]: "export default 1;",
    [`${server}/Migrations/001_Initial.test.ts`]: 'it("companion test", () => {});',
    [`${relay}/20260527044716_baseline/snapshot.json`]: snapshot("first", [
      "00000000-0000-0000-0000-000000000000",
    ]),
    [`${relay}/20260601225421_next/snapshot.json`]: snapshot("second", ["first"]),
  })) {
    yield* write(file, `${source.trimEnd()}\n`);
  }
  yield* git(["add", "."]);
  yield* git(["commit", "--quiet", "-m", "Fork main"]);
  yield* git(["branch", "fork-main"]);
  return { root, write, remove: (file: string) => fs.remove(path.join(root, file)) };
});

it.layer(NodeServices.layer)("fork-invariant gate", (it) => {
  it.effect("passes the fork baseline and rejects each planted regression", () =>
    Effect.gen(function* () {
      const { root, write, remove } = yield* fixture();
      const check = () => gate(root, "fork-main", "upstream");
      expect(yield* check()).toEqual([]);

      for (const [name, file, original, planted] of [
        [
          "Zero telemetry",
          "apps/server/src/tracking.ts",
          null,
          'import { captureException } from "@sentry/node";\n',
        ],
        [
          "Zero telemetry",
          "infra/relay/src/analytics.ts",
          null,
          "const exporter = new OTLPTraceExporter();\n",
        ],
        [
          "Zero telemetry",
          analyticsDoc,
          "S2Code sends no background product analytics.\n",
          "Analytics is enabled by default.\n",
        ],
        [
          "Branding",
          brand,
          '{"legacy": "Existing T3 Code copy", "normal": "S2Code"}\n',
          '{"legacy": "Existing T3 Code copy", "normal": "Download T3 Code"}\n',
        ],
        [
          "Fork symbols and migration registration",
          requestUrl,
          'export const getPublicRequestUrl = () => "T3CODE_FORWARDED_PUBLIC_ORIGIN";\n',
          'export const getPublicRequestUrl = () => "http://localhost";\n',
        ],
        [
          "Fork symbols and migration registration",
          `${server}/Migrations.ts`,
          "yield* runForkMigrations();\n",
          "const runForkMigrations = () => {};\n",
        ],
        [
          "Fork tests",
          forkTest,
          'it("first", () => {});\nit.effect("second", () => {});\n',
          'it("first", () => {});\n',
        ],
        ["Fork tests", forkTest, 'it("first", () => {});\nit.effect("second", () => {});\n', null],
        ["Workflows", ci, ciSource, "jobs:\n  upstream:\n    runs-on: ubuntu-latest\n"],
        [
          "Workflows",
          ci,
          ciSource,
          `${ciSource}  upstream:\n    if: >-\n      \${{ secrets\n        ['UPSTREAM_TOKEN'] }}\n`,
        ],
        ["Workflows", deploy, deploySource, `name: Changed deploy\n${ciSource}`],
        [
          "Server migration numbering",
          `${server}/Migrations/003_Skipped.ts`,
          null,
          "export default 3;\n",
        ],
        [
          "Relay migration snapshot chain",
          `${relay}/20260601225421_next/snapshot.json`,
          `${snapshot("second", ["first"])}\n`,
          snapshot("second", ["first", "other-parent"]),
        ],
      ] as const) {
        if (planted === null) yield* remove(file);
        else yield* write(file, planted);
        expect(yield* check(), file).toEqual([name]);
        if (original === null) yield* remove(file);
        else yield* write(file, original);
      }

      yield* write(ci, `${ciSource}  upstream:\n    if: \${{ secrets.GITHUB_TOKEN }}\n`);
      expect(yield* check()).toEqual([]);
    }),
  );
});
