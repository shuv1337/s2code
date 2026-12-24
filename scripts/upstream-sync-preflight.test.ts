import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe } from "vite-plus/test";

import { classifyPath, gate, unionCatalog } from "./upstream-sync-preflight.ts";

describe("sync bucket priority", () => {
  it.each([
    ["apps/mobile/src/i18n/translations/sv.json", "i18n catalogs (generated)"],
    ["apps/desktop/src/i18n/translations/en.json", "i18n catalogs (generated)"],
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
  it("keeps unilateral locale edits and uses upstream English to break ties", () => {
    const baseEnglish = { changed: ["Before", { name: "name" }], unchanged: "Shared" };
    const theirEnglish = { ...baseEnglish, changed: ["After", { name: "name" }] };
    const ancestor = {
      changed: ["Avant", { name: "name" }],
      unchanged: "Commun",
      upstreamEdit: "Lancer",
      forkEdit: "Ouvrir",
      removed: "À retirer",
    };
    const ours = {
      ...ancestor,
      changed: ["Avant (fork)", { name: "name" }],
      unchanged: "Fork traduction",
      forkEdit: "Ouvrez",
      fork: "Fork seul",
    };
    const theirs = {
      changed: ["Après", { name: "name" }],
      unchanged: "Autre traduction",
      upstreamEdit: "Lire",
      forkEdit: "Ouvrir",
      upstream: "Amont seul",
    };

    expect(unionCatalog(ours, theirs, ancestor, baseEnglish, theirEnglish)).toEqual({
      changed: ["Après", { name: "name" }],
      unchanged: "Fork traduction",
      upstreamEdit: "Lire",
      forkEdit: "Ouvrez",
      fork: "Fork seul",
      upstream: "Amont seul",
    });
  });
});

const analyticsDoc = "docs/internals/08_product-analytics.md";
const ci = ".github/workflows/ci.yml";
const deploy = ".github/workflows/deploy-relay.yml";
const forkTest = "apps/server/src/fork.test.ts";
const sharedTest = "apps/server/src/shared.test.ts";
const retiredTest = "apps/server/src/retired.test.ts";
const swiftTest = "packages/watch-native/Tests/T3WatchKitTests/RelayTests.swift";
const swiftTests = "@Test func sendsRelay() {}\nfunc testLegacyRelay() {}\n";
const shellTest = ".github/scripts/macos-stapler-validate.test.sh";
const requestUrl = "apps/server/src/requestUrl.ts";
const relay = "infra/relay/migrations/postgres";
const directIosMigration = `${relay}/20261130112833_direct_ios_push_claims`;
const server = "apps/server/src/persistence";
const brand = "apps/mobile/src/i18n/translations/en.json";
const snapshot = (id: string, prevIds: ReadonlyArray<string>) => JSON.stringify({ id, prevIds });
const minimalWorkflow = "jobs:\n  ci:\n    runs-on: ubuntu-latest\n";
const retryStep = "      - run: node --test .github/scripts/macos-arm64-runner-retry.test.cjs\n";
const identityStep =
  "      - run: vp test run packages/shared/src/channelIdentity.test.ts packages/shared/src/productIdentity.test.ts scripts/lib/fork-release.test.ts\n";
const failoverStep =
  "      - run: vp test run --reporter=verbose --silent=passed-only apps/server/src/orchestration-v2/UsageLimitFailover.integration.test.ts\n";
const ciSource = `${minimalWorkflow}    steps:\n${retryStep}${identityStep}${failoverStep}`;
const legacyTunnelCleanupDeployBinding =
  "      RELAY_LEGACY_TUNNEL_CLEANUP_MODE: ${{ vars.RELAY_LEGACY_TUNNEL_CLEANUP_MODE }}\n";
const unlimitedTunnelUsersJobBinding =
  "      RELAY_UNLIMITED_TUNNEL_USER_IDS: ${{ secrets.RELAY_UNLIMITED_TUNNEL_USER_IDS }}\n";
const unlimitedTunnelUsersStepBinding =
  "          RELAY_UNLIMITED_TUNNEL_USER_IDS: ${{ secrets.RELAY_UNLIMITED_TUNNEL_USER_IDS }}\n";
const clerkJwtAudienceBinding = "      CLERK_JWT_AUDIENCE: ${{ vars.CLERK_JWT_AUDIENCE }}\n";
const clerkCliOAuthClientIdBinding =
  "      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: ${{ vars.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID }}\n";
const preflightStepWithoutUnlimitedUsers =
  "      - name: Verify fork relay ownership configuration\n        env:\n          RELAY_DB_PASSWORD: ${{ secrets.RELAY_DB_PASSWORD }}\n";
const preflightStepWithUnlimitedUsers = preflightStepWithoutUnlimitedUsers.replace(
  "        env:\n",
  `        env:\n${unlimitedTunnelUsersStepBinding}`,
);
const deployStepWithoutUnlimitedUsers =
  "      - name: Deploy production relay stage\n        run: vp run --filter t3code-relay deploy --stage prod --yes --no-input ${{ inputs.force && '--force' || '' }}\n        env:\n          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n";
const deployStepWithUnlimitedUsers = deployStepWithoutUnlimitedUsers.replace(
  "        env:\n",
  `        env:\n${unlimitedTunnelUsersStepBinding}`,
);
const deploySource = `name: Deploy relay\njobs:\n  deploy_relay:\n    runs-on: ubuntu-latest\n    env:\n${legacyTunnelCleanupDeployBinding}${clerkJwtAudienceBinding}${clerkCliOAuthClientIdBinding}    steps:\n${preflightStepWithUnlimitedUsers}${deployStepWithUnlimitedUsers}`;
const fixtureWorkflows = [
  ".github/workflows/ci-full.yml",
  ".github/workflows/encrypted-windows-build.yml",
  ".github/workflows/tvos.yml",
  ".github/workflows/windows-shim-check.yml",
  ".github/workflows/windows-signing-smoke.yml",
];
const survivingTest = 'it("upstream original", () => {});\n';
const commonTest = `${survivingTest}it("upstream retires this case", () => {});\n`;
const upstreamTest = 'it("upstream addition", () => {});\n';
const forkAddition = 'it("fork addition", () => {});\n';

const makeRepo = Effect.fn("upstreamSyncTest.makeRepo")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-gate-" });
  const run = Effect.fn("upstreamSyncTest.run")(function* (
    command: string,
    args: ReadonlyArray<string>,
    env?: Record<string, string>,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { cwd: root, env, extendEnv: true }),
    );
    const [output, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.all)), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { output, code };
  }, Effect.scoped);
  const git = Effect.fn("upstreamSyncTest.git")(function* (
    args: ReadonlyArray<string>,
    expected = 0,
  ) {
    const result = yield* run("git", ["-c", "core.hooksPath=/dev/null", ...args]);
    expect(result.code, result.output).toBe(expected);
    return result.output.trim();
  });
  const write = Effect.fn("upstreamSyncTest.write")(function* (file: string, source: string) {
    const full = path.join(root, file);
    yield* fs.makeDirectory(path.dirname(full), { recursive: true });
    yield* fs.writeFileString(full, source);
  });

  const script = yield* path.fromFileUrl(new URL("./upstream-sync-preflight.ts", import.meta.url));
  yield* git(["init", "--quiet", "-b", "main"]);
  yield* git(["config", "user.name", "Sync fixture"]);
  yield* git(["config", "user.email", "fixture@example.invalid"]);
  yield* git(["config", "commit.gpgsign", "false"]);
  return {
    root,
    git,
    write,
    cli: (args: ReadonlyArray<string>, env?: Record<string, string>) =>
      run(process.execPath, [script, ...args], env),
    remove: (file: string) => fs.remove(path.join(root, file), { recursive: true }),
    read: (file: string) => fs.readFileString(path.join(root, file)),
  };
});

const fixture = Effect.fn("upstreamSyncTest.fixture")(function* (ancestorTests = commonTest) {
  const repo = yield* makeRepo();
  const { write, git } = repo;
  yield* write("README.md", "Common ancestor");
  yield* write(sharedTest, ancestorTests);
  yield* write(retiredTest, survivingTest);
  yield* git(["add", "."]);
  yield* git(["commit", "--quiet", "-m", "Common ancestor"]);
  yield* git(["branch", "upstream"]);
  for (const file of fixtureWorkflows) yield* write(file, minimalWorkflow);
  for (const [file, source] of Object.entries({
    [analyticsDoc]: "S2Code sends no background product analytics.",
    [ci]: ciSource,
    [deploy]: deploySource,
    [forkTest]: 'it("first", () => {});\nit.effect("second", () => {});\n',
    [sharedTest]: commonTest + forkAddition,
    [retiredTest]: survivingTest + forkAddition,
    [swiftTest]: swiftTests,
    [shellTest]: "assert_eq one one\nassert_eq two two\n",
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
    "apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts":
      'const session = { mcpToolExposure: "compact" };',
    "apps/server/src/mcp/McpToolExposure.ts": "export const COMPACT_EAGER_TOOLS = new Set();",
    [`${server}/Migrations.ts`]: "yield* runForkMigrations();",
    [`${server}/ForkMigrations.ts`]: "export const runForkMigrations = () => {};",
    [`${server}/Migrations/001_Initial.ts`]: "export default 1;",
    [`${server}/Migrations/001_Initial.test.ts`]: 'it("companion test", () => {});',
    [`${relay}/20260527044716_baseline/snapshot.json`]: snapshot("first", [
      "00000000-0000-0000-0000-000000000000",
    ]),
    [`${directIosMigration}/snapshot.json`]: snapshot("second", ["first"]),
  })) {
    yield* write(file, `${source.trimEnd()}\n`);
  }
  yield* git(["add", "."]);
  yield* git(["commit", "--quiet", "-m", "Fork main"]);
  yield* git(["branch", "fork-main"]);
  return repo;
});

type TestRepo = Effect.Success<ReturnType<typeof makeRepo>>;
const createConflict = Effect.fn("upstreamSyncTest.createConflict")(function* (
  { git, write }: TestRepo,
  files: ReadonlyArray<readonly [string, string, string, string]>,
) {
  for (const [file, base] of files) yield* write(file, base);
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "Common ancestor"]);
  yield* git(["switch", "-c", "upstream"]);
  for (const [file, , , theirs] of files) yield* write(file, theirs);
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "Upstream changes"]);
  yield* git(["switch", "main"]);
  for (const [file, , ours] of files) yield* write(file, ours);
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "Fork changes"]);
  yield* git(["merge", "--no-commit", "upstream"], 1);
});

const stubVp = Effect.fn("upstreamSyncTest.stubVp")(function* (repo: TestRepo) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const bin = path.join(repo.root, ".git", "fake-bin");
  yield* repo.write(
    ".git/fake-bin/vp",
    `#!/bin/sh
set -eu
case "$*" in
  'i --offline --no-frozen-lockfile --ignore-scripts')
    test "$(cat pnpm-lock.yaml)" = theirs
    ;;
  'run i18n:generate')
    printf '%s\\n' '{"changed":"Después","fork":"Conservar"}' > src/i18n/translations/es.json
    if [ "\${DROP_FORK_KEY:-}" = 1 ]; then
      printf '%s\\n' '{"changed":"Après"}' > src/i18n/translations/fr.json
    fi
    ;;
  'test run apps/server/src/provider/AgentContextBudget.test.ts --maxWorkers=4 -t agent context matches the committed budget')
    test "$S2CODE_REGENERATE_AGENT_CONTEXT_BUDGET" = true
    printf '%s\\n' '{"mcpToolListJsonBytes":41}' > apps/server/src/provider/agentContextBudget.json
    ;;
  *)
    exit 2
    ;;
esac
`,
  );
  yield* fs.chmod(path.join(bin, "vp"), 0o755);
  const originalPath = yield* Config.String("PATH");
  return { PATH: `${bin}:${originalPath}` };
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
          "apps/mobile/modules/telemetry/ios/MobileTelemetry.swift",
          null,
          "import Sentry\n",
        ],
        [
          "Zero telemetry",
          "apps/mobile/modules/telemetry/android/MobileTelemetry.kt",
          null,
          "import com.google.firebase.analytics.FirebaseAnalytics\n",
        ],
        [
          "Zero telemetry",
          "packages/watch-native/Sources/T3WatchKit/Tracker.swift",
          null,
          "import Sentry\n",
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
          "Branding",
          "apps/web/src/components/DownloadButton.tsx",
          null,
          'const label = gt("Download T3 Code");\n',
        ],
        ["Branding", "docs/README.md", null, "# Use T3 Code\n"],
        ["Branding", "docs/user/clients.md", null, "Connect using T3 Code.\n"],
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
        ["Fork tests", shellTest, "assert_eq one one\nassert_eq two two\n", "assert_eq one one\n"],
        ["Fork tests", sharedTest, commonTest + forkAddition, commonTest],
        ["Fork tests", swiftTest, swiftTests, "@Test func sendsRelay() {}\n"],
        ["Fork tests", swiftTest, swiftTests, "func testLegacyRelay() {}\n"],
        ["Fork tests", swiftTest, swiftTests, null],
        ["Workflows", ci, ciSource, "jobs:\n  upstream:\n    runs-on: ubuntu-latest\n"],
        ["Workflows", ci, ciSource, ciSource.replace(identityStep, "")],
        ["Workflows", ci, ciSource, ciSource.replace(retryStep, "")],
        ["Workflows", ci, ciSource, ciSource.replace(failoverStep, "")],
        ["Workflows", ci, ciSource, `${ciSource}  upstream:\n    runs-on: ubuntu-latest\n`],
        ["Workflows", ".github/workflows/tvos.yml", minimalWorkflow, null],
        ["Workflows", ".github/workflows/mobile-eas-preview-fork.yml", null, minimalWorkflow],
        ["Workflows", ".github/workflows/desktop-macos-preview.yaml", null, minimalWorkflow],
        ["Workflows", ci, ciSource, `env:\n  TOKEN: \${{ secrets.UPSTREAM_TOKEN }}\n${ciSource}`],
        ["Workflows", ci, ciSource, `env:\n  ALL: \${{ toJSON(secrets) }}\n${ciSource}`],
        [
          "Workflows",
          ".github/workflows/incoming.yml",
          null,
          "jobs:\n  upstream:\n    if: >-\n      ${{ secrets\n        ['UPSTREAM_TOKEN'] }}\n",
        ],
        [
          "Workflows",
          deploy,
          deploySource,
          deploySource.replace(preflightStepWithUnlimitedUsers, preflightStepWithoutUnlimitedUsers),
        ],
        ["Workflows", deploy, deploySource, deploySource.replace(clerkCliOAuthClientIdBinding, "")],
        [
          "Workflows",
          deploy,
          deploySource,
          deploySource
            .replace(preflightStepWithUnlimitedUsers, preflightStepWithoutUnlimitedUsers)
            .replace(deployStepWithUnlimitedUsers, deployStepWithoutUnlimitedUsers)
            .replace(
              legacyTunnelCleanupDeployBinding,
              legacyTunnelCleanupDeployBinding + unlimitedTunnelUsersJobBinding,
            ),
        ],
        [
          "Workflows",
          deploy,
          deploySource,
          `${deploySource}      - name: Unrelated step\n        env:\n${unlimitedTunnelUsersStepBinding}        run: true\n`,
        ],
        [
          "Workflows",
          ".github/workflows/incoming-owner-secret.yml",
          null,
          `jobs:\n  incoming:\n    runs-on: ubuntu-latest\n    env:\n${unlimitedTunnelUsersJobBinding}`,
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
          `${directIosMigration}/snapshot.json`,
          `${snapshot("second", ["first"])}\n`,
          snapshot("second", ["first", "other-parent"]),
        ],
        [
          "Relay migration snapshot chain",
          `${directIosMigration}/snapshot.json`,
          `${snapshot("second", ["first"])}\n`,
          snapshot("changed-id", ["first"]),
        ],
      ] as const) {
        if (planted === null) yield* remove(file);
        else yield* write(file, planted);
        expect(yield* check(), file).toEqual([name]);
        if (original === null) yield* remove(file);
        else yield* write(file, original);
      }

      yield* write(ci, `env:\n  TOKEN: \${{ secrets.GITHUB_TOKEN }}\n${ciSource}`);
      expect(yield* check()).toEqual([]);
      yield* remove(directIosMigration);
      expect(yield* check()).toEqual(["Relay migration snapshot chain"]);
    }),
  );

  it.effect("requires the fork and upstream additions to a test file that predates the fork", () =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture();
      yield* git(["switch", "upstream"]);
      yield* write(sharedTest, commonTest + upstreamTest);
      yield* git(["add", sharedTest]);
      yield* git(["commit", "-m", "Upstream adds a test"]);
      yield* git(["switch", "main"]);
      const check = () => gate(root, "fork-main", "upstream");
      expect(yield* check()).toEqual([]);
      yield* git(["merge", "--no-commit", "upstream"], 1);
      yield* write(sharedTest, commonTest + upstreamTest);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, commonTest + forkAddition);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, commonTest + forkAddition + upstreamTest);
      expect(yield* check()).toEqual([]);
    }),
  );

  it.effect("checks a fork replay suite that followed an upstream move at its destination", () =>
    Effect.gen(function* () {
      const { root, git, write, remove } = yield* fixture();
      const replay = "apps/server/src/orchestration-v2/testkit/Grok.integration.test.ts";
      const moved = "apps/server/replays/Grok.replay.test.ts";
      const suite = (driver: string) =>
        `describe("Grok replay fixtures", () => {\n  itRunsReplayFixtures("${driver}", run);\n});\n`;
      yield* write(replay, suite("grok"));
      yield* git(["add", "."]);
      yield* git(["commit", "--quiet", "-m", "Fork replay suite"]);
      yield* git(["branch", "-f", "fork-main"]);
      const check = (target = moved) =>
        gate(root, "fork-main", "upstream", undefined, undefined, { [replay]: target });
      yield* remove(replay);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(moved, suite("grok"));
      expect(yield* check()).toEqual([]);
      yield* write(moved, 'describe("Grok replay fixtures", () => {});\n');
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(moved, suite("pi"));
      expect(yield* check()).toEqual(["Fork tests"]);
      // Vitest fails a file with a suite that registers nothing, even when every case is there.
      yield* write(moved, `${suite("grok")}describe("Grok leftovers", () => {});\n`);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(
        forkTest,
        `it("first", () => {});\nit.effect("second", () => {});\n${suite("grok")}`,
      );
      expect(yield* check(forkTest)).toEqual(["Fork tests"]);
      // Once merged, the move is complete: its target is a baseline file and its source is gone.
      yield* write(moved, suite("grok"));
      yield* git(["add", "-A"]);
      yield* git(["commit", "--quiet", "-m", "Merged move"]);
      yield* git(["branch", "-f", "fork-main"]);
      expect(yield* check()).toEqual([]);
    }),
  );

  it.effect("reports a suite emptied of cases the extractor cannot see", () =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture();
      const live = (title: string) => `  effectIt.live("${title}", () => Effect.void);\n`;
      const worker = (cases: string) => `describe("worker runtime", () => {\n${cases}});\n`;
      yield* write(forkTest, worker(live("restarts")));
      yield* git(["add", "."]);
      yield* git(["commit", "--quiet", "-m", "Fork live suite"]);
      yield* git(["branch", "-f", "fork-main"]);
      yield* write(forkTest, worker(live("restarts") + live("refreshes")));
      expect(yield* gate(root, "fork-main", "upstream")).toEqual([]);
      yield* write(forkTest, worker(""));
      expect(yield* gate(root, "fork-main", "upstream")).toEqual(["Fork tests"]);
    }),
  );

  it.effect("only credits a fork-test rename for one surplus destination declaration", () =>
    Effect.gen(function* () {
      const { root, write } = yield* fixture();
      const declaration = (title: string) => `it("${title}", () => {});\n`;
      const title = (name: string) => JSON.stringify([name]);
      const renames = { [forkTest]: { [title("first")]: title("renamed") } };
      const check = () => gate(root, "fork-main", "upstream", undefined, renames);
      yield* write(forkTest, declaration("renamed") + declaration("second"));
      expect(yield* check()).toEqual([]);
      yield* write(forkTest, declaration("second"));
      expect(yield* check()).toEqual(["Fork tests"]);
      expect(
        yield* gate(root, "fork-main", "upstream", undefined, {
          [forkTest]: { [title("first")]: title("second") },
        }),
      ).toEqual(["Fork tests"]);

      yield* write(forkTest, declaration("renamed"));
      expect(
        yield* gate(root, "fork-main", "upstream", undefined, {
          [forkTest]: { ...renames[forkTest], [title("second")]: title("renamed") },
        }),
      ).toEqual(["Fork tests"]);
    }),
  );

  it.effect("does not credit an upstream test as a fork rename", () =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture();
      const replacement = 'it("renamed fork addition", () => {});\n';
      yield* git(["switch", "upstream"]);
      yield* write(sharedTest, commonTest + replacement);
      yield* git(["commit", "-am", "Upstream adds a same-titled test"]);
      yield* git(["switch", "main"]);
      const check = () =>
        gate(root, "fork-main", "upstream", undefined, {
          [sharedTest]: { '["fork addition"]': '["renamed fork addition"]' },
        });
      yield* write(sharedTest, commonTest + replacement);
      expect(yield* check()).toEqual(["Fork tests"]);

      yield* write(sharedTest, commonTest + forkAddition);
      yield* git(["merge", "--no-commit", "upstream"], 1);
      yield* write(sharedTest, commonTest + replacement + replacement);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, commonTest + replacement + forkAddition);
      expect(yield* check()).toEqual([]);
    }),
  );

  it.effect("reserves an existing fork rename destination even if upstream retired it", () =>
    Effect.gen(function* () {
      const second = 'it("second", () => {});\n';
      const alpha = 'it("alpha", () => {});\n';
      const { root, git, write } = yield* fixture(survivingTest + second);
      yield* write(sharedTest, survivingTest + second + alpha);
      yield* git(["commit", "-am", "Fork adds alpha and retains second"]);
      yield* git(["branch", "-f", "fork-main"]);
      yield* git(["switch", "upstream"]);
      yield* write(sharedTest, survivingTest);
      yield* git(["commit", "-am", "Upstream retires second"]);
      yield* git(["switch", "main"]);
      yield* git(["merge", "--no-commit", "upstream"], 1);

      const check = () =>
        gate(root, "fork-main", "upstream", undefined, {
          [sharedTest]: { '["alpha"]': '["second"]' },
        });
      yield* write(sharedTest, survivingTest + second);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, survivingTest + second + second);
      expect(yield* check()).toEqual([]);
    }),
  );

  it.effect(
    "requires upstream additions without restoring cases previously retired by the fork",
    () =>
      Effect.gen(function* () {
        const { root, git, write } = yield* fixture();
        yield* write(sharedTest, survivingTest);
        yield* git(["add", sharedTest]);
        yield* git(["commit", "-m", "Fork retired a case"]);
        yield* git(["branch", "-f", "fork-main"]);
        yield* git(["switch", "upstream"]);
        yield* write(sharedTest, commonTest + upstreamTest);
        yield* git(["add", sharedTest]);
        yield* git(["commit", "-m", "Upstream adds a case"]);
        yield* git(["switch", "main"]);
        yield* git(["merge", "--no-commit", "upstream"], 1);
        const check = () => gate(root, "fork-main", "upstream");
        yield* write(sharedTest, survivingTest);
        expect(yield* check()).toEqual(["Fork tests"]);
        yield* write(sharedTest, survivingTest + upstreamTest);
        expect(yield* check()).toEqual([]);
      }),
  );

  it.effect("preserves the fork addition when both sides retire the same ancestor case", () =>
    Effect.gen(function* () {
      const cases = (...names: readonly string[]) =>
        names.map((name) => `it("${name}", () => {});\n`).join("");
      const { root, git, write } = yield* fixture(cases("A", "B", "C"));
      yield* write(sharedTest, cases("A", "F"));
      yield* git(["add", sharedTest]);
      yield* git(["commit", "-m", "Fork retires B and C and adds F"]);
      yield* git(["branch", "-f", "fork-main"]);
      yield* git(["switch", "upstream"]);
      yield* write(sharedTest, cases("A", "C"));
      yield* git(["add", sharedTest]);
      yield* git(["commit", "-m", "Upstream retires B"]);
      yield* git(["switch", "main"]);
      yield* git(["merge", "--no-commit", "upstream"], 1);
      const check = () => gate(root, "fork-main", "upstream");
      yield* write(sharedTest, cases("A"));
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, cases("A", "C"));
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, cases("A", "F"));
      expect(yield* check()).toEqual([]);
    }),
  );

  it.effect.each([
    {
      label: "parameterized additions",
      fork: 'it.each([1])("fork-each", () => {});\n',
      upstream: 'it.each([2])("up-each", () => {});\n',
    },
    {
      label: "tagged parameterized additions with modifiers",
      fork: 'it.concurrent.each`value\\n${1}`("fork-tag", () => {});\n',
      upstream: 'test.only.each`value\\n${2}`("up-tag", () => {});\n',
    },
    {
      label: "identical titles under distinct nested describe blocks",
      fork: 'describe("outer", () => describe("two", () => it("same", () => {})));\n',
      upstream: 'describe("outer", () => describe("one", () => it("same", () => {})));\n',
    },
    {
      label: "an upstream parameterized retirement",
      ancestor: 'it.each([1])("old", () => {});\n',
      fork: forkAddition,
      upstream: "",
    },
    {
      label: "a removed regular-expression assertion",
      ancestor: 'const matches = /^ok$/.test("ok");\n',
      fork: forkAddition,
      upstream: "",
    },
    {
      label: "guarded tests and an unused conditional factory",
      ancestor: "it.live.skipIf(true);\n",
      fork: 'it.live.skipIf(false)("fork-guarded", () => {});\n',
      upstream: 'test.runIf(true).each([1])("upstream-guarded", () => {});\n',
    },
    {
      label: "a direct call through an assigned conditional factory",
      fork: 'const shellIt = it.skipIf(false);\nshellIt("fork-direct", () => {});\n',
      missing: "const shellIt = it.skipIf(false);\n",
      upstream: upstreamTest,
    },
    {
      label: "a parameterized call through an assigned conditional factory",
      fork: 'const shellIt = test.runIf(true);\nshellIt.each([1])("fork-each", () => {});\n',
      missing: "const shellIt = test.runIf(true);\n",
      upstream: upstreamTest,
    },
    {
      label: "a focused call through an assigned conditional factory",
      fork: 'const focusIt = it.runIf(true);\nfocusIt.only("fork-only", () => {});\n',
      missing: "const focusIt = it.runIf(true);\n",
      upstream: upstreamTest,
    },
    {
      label: "a todo call through a cast conditional factory",
      fork: 'const todoIt = (it.skipIf(false) as typeof it);\ntodoIt.todo("fork-todo");\n',
      missing: "const todoIt = (it.skipIf(false) as typeof it);\n",
      upstream: upstreamTest,
    },
    {
      label: "a focused call on an inline conditional factory",
      fork: 'it.skipIf(false).only("fork-inline-only", () => {});\n',
      upstream: upstreamTest,
    },
    {
      label: "a renamed parameterized for call on an inline conditional factory",
      fork: 'it.skipIf(false).for([1])("fork-for", () => {});\n',
      missing: 'it.skipIf(false).for([1])("renamed-for", () => {});\n',
      upstream: upstreamTest,
    },
    {
      label: "a call through a reassigned let instead of the fork test",
      fork: forkAddition,
      missing: [
        "let guardIt = it.runIf(true);",
        "guardIt = console.log;",
        'guardIt("fork addition", () => {});\n',
      ].join("\n"),
      upstream: upstreamTest,
    },
  ])("checks test identities for $label", ({ ancestor = "", fork, missing = "", upstream }) =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture(survivingTest + ancestor);
      yield* write(sharedTest, survivingTest + ancestor + fork);
      yield* git(["commit", "-am", "Add fork coverage"]);
      yield* git(["branch", "-f", "fork-main"]);
      yield* git(["switch", "upstream"]);
      yield* write(sharedTest, survivingTest + upstream);
      yield* git(["commit", "-am", "Change upstream coverage"]);
      yield* git(["switch", "main"]);
      yield* git(["merge", "--no-commit", "upstream"], 1);
      const check = () => gate(root, "fork-main", "upstream");
      yield* write(sharedTest, survivingTest + upstream + missing);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, survivingTest + upstream + fork);
      expect(yield* check()).toEqual([]);
    }),
  );

  it.effect("checks the rest of a line after allowing a compatibility name", () =>
    Effect.gen(function* () {
      const { root, write } = yield* fixture();
      const file = "apps/web/src/components/settings/ThemeImportDialog.tsx";
      const check = () => gate(root, "fork-main", "upstream");
      yield* write(file, 'const copy = { upstreamName: "T3 Code", label: "Open in S2Code" };\n');
      expect(yield* check()).toEqual([]);
      yield* write(file, 'const copy = { upstreamName: "T3 Code", label: "Open in T3 Code" };\n');
      expect(yield* check()).toEqual(["Branding"]);
    }),
  );

  it.effect(
    "accepts a removed upstream case and only allows an explicitly retired fork suite",
    () =>
      Effect.gen(function* () {
        const { root, git, write, remove } = yield* fixture();
        yield* git(["switch", "upstream"]);
        yield* git(["rm", retiredTest]);
        yield* write(sharedTest, survivingTest);
        yield* git(["add", sharedTest]);
        yield* git(["commit", "-m", "Retire upstream suite and case"]);
        yield* git(["switch", "main"]);
        yield* git(["merge", "--no-commit", "upstream"], 1);
        yield* remove(retiredTest);
        yield* write(sharedTest, survivingTest + forkAddition);
        expect(yield* gate(root, "fork-main", "upstream")).toEqual(["Fork tests"]);

        const logs: string[] = [];
        const console = yield* Console.Console;
        const deletions = [
          { path: retiredTest, reason: "Coverage moved to the replacement suite." },
        ];
        const check = gate(root, "fork-main", "upstream", deletions).pipe(
          Effect.provideService(Console.Console, {
            ...console,
            log: (message) => logs.push(String(message)),
          }),
        );
        expect(yield* check).toEqual([]);
        expect(logs).toContain(
          `  Allowed upstream deletion ${retiredTest}: Coverage moved to the replacement suite.`,
        );
        yield* write(sharedTest, survivingTest);
        expect(yield* check).toEqual(["Fork tests"]);
      }),
  );

  it.effect("retires one named fork case only while upstream does not declare it", () =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture();
      const retired = [
        {
          path: sharedTest,
          name: JSON.stringify(["fork addition"]),
          reason: "Upstream replaced it.",
        },
      ];
      const check = () => gate(root, "fork-main", "upstream", retired);
      const mergeUpstream = Effect.fn("upstreamSyncTest.mergeUpstream")(function* (
        upstreamSource: string,
      ) {
        yield* git(["switch", "upstream"]);
        yield* write(sharedTest, upstreamSource);
        yield* git(["commit", "--quiet", "-am", "Upstream changes the suite"]);
        yield* git(["switch", "main"]);
        yield* git(["merge", "--no-commit", "upstream"], 1);
      });

      yield* mergeUpstream(commonTest + upstreamTest);
      yield* write(sharedTest, commonTest + upstreamTest);
      expect(yield* check()).toEqual([]);
      expect(yield* gate(root, "fork-main", "upstream")).toEqual(["Fork tests"]);

      // A second declaration with the same name is more than the one retired case.
      yield* git(["merge", "--abort"]);
      yield* write(sharedTest, commonTest + forkAddition + forkAddition);
      yield* git(["commit", "--quiet", "-am", "Fork declares the case twice"]);
      yield* git(["branch", "-f", "fork-main"]);
      yield* git(["merge", "--no-commit", "upstream"], 1);
      yield* write(sharedTest, commonTest + upstreamTest);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(sharedTest, commonTest + upstreamTest + forkAddition);
      expect(yield* check()).toEqual([]);

      // Upstream declaring the retired name again makes the exemption stale.
      yield* git(["merge", "--abort"]);
      yield* mergeUpstream(commonTest + upstreamTest + forkAddition);
      yield* write(sharedTest, commonTest + upstreamTest + forkAddition);
      expect(yield* check()).toEqual(["Fork tests"]);
    }),
  );

  it.effect("keeps the fork floor when a fork-modified suite upstream deleted is kept", () =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture();
      yield* git(["switch", "upstream"]);
      yield* git(["rm", "--quiet", retiredTest]);
      yield* git(["commit", "--quiet", "-m", "Upstream deletes the suite"]);
      yield* git(["switch", "main"]);
      yield* git(["merge", "--no-commit", "upstream"], 1);
      const check = () => gate(root, "fork-main", "upstream");
      yield* write(retiredTest, forkAddition);
      expect(yield* check()).toEqual(["Fork tests"]);
      yield* write(retiredTest, survivingTest + forkAddition);
      expect(yield* check()).toEqual([]);
    }),
  );

  it.effect.each([
    { label: "tuple arguments", arguments: "[(1, 2)]" },
    { label: "deeply nested arguments", arguments: "[make(.value(other(1)))]" },
    { label: "quoted parentheses", arguments: String.raw`["\")"]` },
  ])("counts a Swift test with $label once", ({ arguments: argumentsSource }) =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture();
      yield* write(
        swiftTest,
        `${swiftTests}@Test(arguments: ${argumentsSource})\nfunc testArguments(value: Value) {}\n`,
      );
      yield* git(["commit", "-am", "Fork Swift coverage"]);
      yield* git(["branch", "-f", "fork-main"]);
      const check = () => gate(root, "fork-main", "upstream");
      yield* write(
        swiftTest,
        `${swiftTests}@Test(arguments: [1, 2])\nfunc testArguments(value: Int) {}\n`,
      );
      expect(yield* check()).toEqual([]);
      yield* write(swiftTest, swiftTests);
      expect(yield* check()).toEqual(["Fork tests"]);
    }),
  );

  it.effect("does not protect Swift fixture directories or files", () =>
    Effect.gen(function* () {
      const { root, git, write, remove } = yield* fixture();
      const fixtures = ["Fixtures/Payloads.swift", "Fixtures.swift", "PayloadFixtures.swift"].map(
        (file) => `packages/watch-native/Tests/T3WatchKitTests/${file}`,
      );
      for (const file of fixtures) yield* write(file, "let payload = 1\n");
      yield* git(["add", ...fixtures]);
      yield* git(["commit", "--quiet", "-m", "Add Swift fixtures"]);
      yield* git(["branch", "-f", "fork-main"]);
      for (const file of fixtures) yield* remove(file);
      expect(yield* gate(root, "fork-main", "upstream")).toEqual([]);
    }),
  );

  it.effect.each([
    { label: "an active workflow", extension: "yml", failures: [] },
    { label: "a disabled template", extension: "yml.disabled", failures: ["Workflows"] },
  ])("checks the secret baseline when renaming $label", ({ extension, failures }) =>
    Effect.gen(function* () {
      const { root, git, write } = yield* fixture();
      const before = `.github/workflows/release.${extension}`;
      const after = ".github/workflows/publish.yml";
      const source = `${minimalWorkflow}    env:\n      TOKEN: \${{ secrets.RELEASE_TOKEN }}\n`;
      yield* write(before, source);
      yield* git(["add", before]);
      yield* git(["commit", "--quiet", "-m", "Release workflow"]);
      yield* git(["branch", "-f", "fork-main"]);
      yield* git(["mv", before, after]);
      const check = () => gate(root, "fork-main", "upstream");
      expect(yield* check()).toEqual(failures);
      yield* write(after, `${source}      OTHER: \${{ secrets.UPSTREAM_TOKEN }}\n`);
      expect(yield* check()).toEqual(["Workflows"]);
    }),
  );

  it.effect("rejects a bare T3 product name in user docs only", () =>
    Effect.gen(function* () {
      const { root, write, remove } = yield* fixture();
      const check = () => gate(root, "fork-main", "upstream");
      const doc = "docs/user/foo.md";
      yield* write(doc, "Open the T3 thread.\n");
      yield* write(
        "docs/user/workflows.md",
        "```ts\nconst { workflow } = T3;\n```\n- `T3`, `Effect`, and `Schema` are globals.\n",
      );
      expect(yield* check()).toEqual([]);
      for (const copy of [
        "Restart T3; then reconnect.",
        "T3 pauses sending.",
        "The status reads `T3 pauses sending`.",
        "Restart `T3`.",
        "Set the app = T3;",
      ]) {
        yield* write(doc, `${copy}\n`);
        expect(yield* check(), copy).toEqual(["Branding"]);
      }
      yield* remove(doc);
      yield* write("apps/web/src/components/Pause.tsx", 'const label = "T3 pauses sending";\n');
      expect(yield* check()).toEqual([]);
    }),
  );
});

it.layer(NodeServices.layer)("preflight commands", (it) => {
  it.effect("fetches and pins an untagged advance on upstream main", () =>
    Effect.gen(function* () {
      const remote = yield* makeRepo();
      const local = yield* makeRepo();
      yield* remote.write("upstream.txt", "Tagged revision\n");
      yield* remote.git(["add", "."]);
      yield* remote.git(["commit", "-m", "Initial upstream"]);
      yield* remote.git(["tag", "v1.0.0"]);
      yield* local.git(["remote", "add", "upstream", remote.root]);
      yield* local.git(["fetch", "upstream"]);
      yield* local.git(["switch", "-c", "fork", "upstream/main"]);
      yield* local.git(["config", "merge.weave.driver", "true"]);
      const stale = yield* local.git(["rev-parse", "upstream/main"]);
      yield* remote.write("upstream.txt", "Untagged revision\n");
      yield* remote.git(["add", "."]);
      yield* remote.git(["commit", "-m", "Untagged advance"]);
      const advance = yield* remote.git(["rev-parse", "HEAD"]);
      expect(advance).not.toBe(stale);

      const result = yield* local.cli(["inventory", "--base", "fork"]);
      expect(result.code, result.output).toBe(0);
      expect(yield* local.git(["rev-parse", "upstream/main"])).toBe(advance);
      expect(result.output).toContain("1 behind, 0 ahead");
      expect(yield* local.read(`.cache/sync/${advance}/inventory.json`)).toContain(
        `"upstream": "${advance}"`,
      );
    }),
  );

  it.effect("lists clean weave merges that differ from or conflict in a line merge", () =>
    Effect.gen(function* () {
      const remote = yield* makeRepo();
      const local = yield* makeRepo();
      const common = "first\n\nunchanged\n\nlast\n";
      yield* remote.write(".gitattributes", "*.weave merge=weave\n");
      for (const file of ["differs.weave", "conflicts.weave", "agrees.weave", "plain.txt"]) {
        yield* remote.write(file, common);
      }
      yield* remote.git(["add", "."]);
      yield* remote.git(["commit", "-m", "Common ancestor"]);
      yield* local.git(["remote", "add", "upstream", remote.root]);
      yield* local.git(["fetch", "upstream"]);
      yield* local.git(["switch", "-c", "fork", "upstream/main"]);
      yield* local.git(["config", "merge.weave.driver", "true"]);
      for (const file of ["differs.weave", "conflicts.weave", "agrees.weave", "plain.txt"]) {
        yield* local.write(file, common.replace("first", "ours"));
      }
      yield* local.git(["commit", "-am", "Fork changes"]);
      yield* remote.write("differs.weave", common.replace("last", "theirs"));
      yield* remote.write("conflicts.weave", common.replace("first", "theirs"));
      yield* remote.write("agrees.weave", common.replace("first", "ours"));
      yield* remote.write("plain.txt", common.replace("first", "theirs"));
      yield* remote.git(["commit", "-am", "Upstream changes"]);
      const upstream = yield* remote.git(["rev-parse", "HEAD"]);

      const result = yield* local.cli(["inventory", "--base", "fork"]);
      expect(result.code, result.output).toBe(0);
      const output = `.cache/sync/${upstream}`;
      expect(JSON.parse(yield* local.read(`${output}/inventory.json`))).toMatchObject({
        conflictCount: 1,
        entries: [
          {
            file: "conflicts.weave",
            conflicted: false,
            weaveDivergent: "line merge conflicts",
          },
          {
            file: "differs.weave",
            conflicted: false,
            weaveDivergent: "clean line merge differs",
          },
          { file: "plain.txt", conflicted: true, weaveDivergent: null },
        ],
      });
      const workOrder = yield* local.read(`${output}/work-order.md`);
      expect(workOrder).toContain("weave-divergent: review (line merge conflicts)");
      expect(workOrder).toContain("weave-divergent: review (clean line merge differs)");
      expect(workOrder).not.toContain("agrees.weave");

      yield* local.git(["merge", "--no-commit", upstream], 1);
      const resolution = yield* local.cli(["resolve-mechanical"]);
      expect(resolution.code, resolution.output).toBe(0);
      expect(resolution.output).toContain("differs.weave: weave-divergent: review");
      expect(yield* local.git(["diff", "--name-only", "--diff-filter=U"])).toBe("plain.txt");
    }),
  );

  it.effect("defers blocked mechanics, keeps the fork asset, and leaves docs for the builder", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo();
      const outside = yield* repo.cli(["resolve-mechanical"]);
      expect(outside.code).toBe(1);
      expect(outside.output).toContain("requires a merge in progress");
      const asset = "apps/mobile/assets/android-icon-mark.png";
      const lock = "pnpm-lock.yaml";
      const manifest = "apps/web/package.json";
      const patch = "patches/provider.patch";
      const source = "apps/web/src/View.tsx";
      const en = "apps/web/src/i18n/translations/en.json";
      const budget = "apps/server/src/provider/agentContextBudget.json";
      const doc = "docs/user/example.md";
      const conflicts = [asset, lock, manifest, patch, source, en, budget, doc];
      yield* createConflict(
        repo,
        conflicts.map((file) => [file, "before\n", "fork\n", "upstream\n"]),
      );
      const docConflict =
        "<<<<<<< ours — interstitial `file_header` (test)\nfork\n=======\nupstream\n>>>>>>> theirs — interstitial `file_header` (test)\n";
      yield* repo.write(doc, docConflict);
      const vp = yield* stubVp(repo);
      const result = yield* repo.cli(["resolve-mechanical"], vp);
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain(
        `Deferred ${lock}: resolve package manifests and patches first.`,
      );
      expect(result.output).toContain(
        "Deferred apps/web catalogs: resolve i18n source conflicts first.",
      );
      expect(result.output).toContain(`Deferred ${budget}: resolve the remaining conflicts`);
      expect(yield* repo.git(["show", `:${asset}`])).toBe("fork");
      expect(yield* repo.read(doc)).toBe(docConflict);
      expect((yield* repo.git(["diff", "--name-only", "--diff-filter=U"])).split("\n")).toEqual(
        [lock, manifest, patch, source, en, budget, doc].sort(),
      );
      yield* repo.git(["checkout", "--ours", "--", manifest]);
      yield* repo.git(["add", "--", manifest]);
      const patchBlocked = yield* repo.cli(["resolve-mechanical"], vp);
      expect(patchBlocked.code, patchBlocked.output).toBe(0);
      expect(patchBlocked.output).toContain(
        `Deferred ${lock}: resolve package manifests and patches first.`,
      );
    }),
  );

  it.effect(
    "stops on a dropped fork-only catalog key and stages only generated files on retry",
    () =>
      Effect.gen(function* () {
        const repo = yield* makeRepo();
        const en = "apps/web/src/i18n/translations/en.json";
        const fr = "apps/web/src/i18n/translations/fr.json";
        const es = "apps/web/src/i18n/translations/es.json";
        const esBefore = '{"changed":"Antes","fork":"Conservar"}\n';
        const unrelated = "apps/web/src/i18n/translations/notes.txt";
        yield* createConflict(repo, [
          [
            en,
            '{"changed":"Before"}\n',
            '{"changed":"Fork","fork":"Fork only"}\n',
            '{"changed":"After"}\n',
          ],
          [
            fr,
            '{"changed":"Avant"}\n',
            '{"changed":"Avant fork","fork":"Gardez"}\n',
            '{"changed":"Après"}\n',
          ],
          [es, esBefore, esBefore, esBefore],
        ]);
        yield* repo.write(unrelated, "A local note.\n");
        const vp = yield* stubVp(repo);
        const failed = yield* repo.cli(["resolve-mechanical"], { ...vp, DROP_FORK_KEY: "1" });
        expect(failed.code).toBe(1);
        expect(failed.output).toContain(`${fr}: missing fork-only key fork`);
        expect(yield* repo.read(es)).toBe(esBefore);
        expect((yield* repo.git(["diff", "--name-only", "--diff-filter=U"])).split("\n")).toEqual([
          en,
          fr,
        ]);

        const result = yield* repo.cli(["resolve-mechanical"], vp);
        expect(result.code, result.output).toBe(0);
        expect(yield* repo.git(["diff", "--name-only", "--diff-filter=U"])).toBe("");
        expect(yield* repo.git(["show", `:${es}`])).toBe(
          '{"changed":"Después","fork":"Conservar"}',
        );
        expect(yield* repo.git(["show", `:${fr}`])).toBe(
          '{\n  "changed": "Après",\n  "fork": "Gardez"\n}',
        );
        expect(yield* repo.git(["ls-files", "--others", "--exclude-standard"])).toBe(unrelated);
      }),
  );

  it.effect(
    "installs the upstream lock offline without scripts and prints old and new budget values",
    () =>
      Effect.gen(function* () {
        const repo = yield* makeRepo();
        const lock = "pnpm-lock.yaml";
        const budget = "apps/server/src/provider/agentContextBudget.json";
        yield* createConflict(repo, [
          [lock, "old\n", "ours\n", "theirs\n"],
          [
            budget,
            '{"mcpToolListJsonBytes":43}\n',
            '{"mcpToolListJsonBytes":42}\n',
            '{"mcpToolListJsonBytes":44}\n',
          ],
        ]);
        const vp = yield* stubVp(repo);
        const result = yield* repo.cli(["resolve-mechanical"], vp);
        expect(result.code, result.output).toBe(0);
        expect(result.output).toContain("mcpToolListJsonBytes: 42 -> 41 bytes");
        expect(yield* repo.git(["show", `:${lock}`])).toBe("theirs");
        expect(yield* repo.git(["show", `:${budget}`])).toBe('{"mcpToolListJsonBytes":41}');
        expect(yield* repo.git(["diff", "--name-only", "--diff-filter=U"])).toBe("");
      }),
  );
});
