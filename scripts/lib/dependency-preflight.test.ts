// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise the CLI before third-party code loads.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Create and remove disposable pnpm lock and link fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Use host paths for the CLI fixture.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { dependencyPreflightProblem } from "./dependency-preflight.ts";

const lockfile = `lockfileVersion: '9.0'

importers:
  scripts:
    dependencies:
      tool:
        specifier: ^1.0.0
        version: 1.0.0

packages:
  tool@1.0.0:
    resolution: {integrity: sha512-tool}

snapshots:
  tool@1.0.0: {}
`;
const installedLockfile = "node_modules/.pnpm/lock.yaml";

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dependency-preflight-"));
  return {
    root,
    write(file: string, content: string) {
      const path = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, content);
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("skips fixtures or installs without pnpm's virtual-store lockfile", () => {
  using checkout = fixture();
  checkout.write("pnpm-lock.yaml", lockfile);
  expect(dependencyPreflightProblem(checkout.root)).toBeUndefined();
});

it("ignores pnpm's separate bootstrap metadata and Windows line endings", () => {
  using checkout = fixture();
  checkout.write(
    "pnpm-lock.yaml",
    `---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n\n---\n${lockfile}`.replaceAll(
      "\n",
      "\r\n",
    ),
  );
  checkout.write(installedLockfile, lockfile);
  expect(dependencyPreflightProblem(checkout.root)).toBeUndefined();
});

it("ignores YAML comments and accepts a filtered subset of installed importers and snapshots", () => {
  using checkout = fixture();
  checkout.write(
    "pnpm-lock.yaml",
    lockfile.replace("  scripts:", "  extras: {}\n  scripts:") + "  extra@1.0.0: {}\n",
  );
  checkout.write(
    installedLockfile,
    lockfile.replace("  scripts:", "  # script workspace\n  scripts: # installed"),
  );
  expect(dependencyPreflightProblem(checkout.root)).toBeUndefined();
});

it.each([
  ["importer versions", lockfile.replace("version: 1.0.0", "version: 1.1.0")],
  ["transitive snapshots", lockfile.replace("tool@1.0.0: {}", "tool@1.0.0:\n    optional: true")],
  ["package resolutions", lockfile.replace("sha512-tool", "sha512-other")],
])("rejects drift in %s", (_section, stale) => {
  using checkout = fixture();
  checkout.write("pnpm-lock.yaml", lockfile);
  checkout.write(installedLockfile, stale);
  expect(dependencyPreflightProblem(checkout.root)).toContain("differs");
});

it("checks workspace dependencies even when the lockfiles agree", () => {
  using checkout = fixture();
  checkout.write("pnpm-lock.yaml", lockfile);
  checkout.write(installedLockfile, lockfile);
  checkout.write(
    "scripts/package.json",
    JSON.stringify({ dependencies: { "@example/tool": "workspace:*", other: "^1" } }),
  );
  const target = NodePath.join(checkout.root, "packages/tool");
  const link = NodePath.join(checkout.root, "scripts/node_modules/@example/tool");
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  checkout.write("packages/tool/package.json", '{"name":"@example/tool"}');
  NodeFS.symlinkSync(target, link, "junction");
  expect(dependencyPreflightProblem(checkout.root)).toBeUndefined();
  checkout.write("packages/tool/package.json", '{"name":"@example/other"}');
  expect(dependencyPreflightProblem(checkout.root)).toContain(
    "workspace dependency @example/tool links to a different package",
  );
  NodeFS.rmSync(NodePath.join(target, "package.json"));
  expect(dependencyPreflightProblem(checkout.root)).toContain(
    "cannot resolve workspace dependency @example/tool",
  );
});

it("verifies pnpm workspace aliases by their target package or path", () => {
  using checkout = fixture();
  checkout.write("pnpm-lock.yaml", lockfile);
  checkout.write(installedLockfile, lockfile);
  checkout.write("packages/tool/package.json", '{"name":"@example/tool"}');
  checkout.write("packages/other/package.json", '{"name":"@example/other"}');
  for (const alias of ["tool", "near"]) {
    const link = NodePath.join(checkout.root, "scripts/node_modules", alias);
    NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
    NodeFS.symlinkSync(NodePath.join(checkout.root, "packages/tool"), link, "junction");
  }
  const dependOn = (near: string) =>
    checkout.write(
      "scripts/package.json",
      JSON.stringify({ dependencies: { tool: "workspace:@example/tool@*", near } }),
    );
  dependOn("workspace:../packages/tool");
  expect(dependencyPreflightProblem(checkout.root)).toBeUndefined();
  for (const stale of ["workspace:../packages/other", "workspace:@example/other@^1.0.0"]) {
    dependOn(stale);
    expect(dependencyPreflightProblem(checkout.root)).toContain(
      "workspace dependency near links to a different package",
    );
  }
});

it("checks workspace links without virtual-store metadata and rejects links to another checkout", () => {
  using checkout = fixture();
  using other = fixture();
  checkout.write("pnpm-workspace.yaml", "packages:\n  - scripts\n");
  checkout.write("scripts/package.json", '{"dependencies":{"@example/tool":"workspace:*"}}');
  expect(dependencyPreflightProblem(checkout.root)).toContain(
    "cannot resolve workspace dependency",
  );
  other.write("packages/tool/package.json", "{}");
  const link = NodePath.join(checkout.root, "scripts/node_modules/@example/tool");
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(NodePath.join(other.root, "packages/tool"), link, "junction");
  expect(dependencyPreflightProblem(checkout.root)).toContain("points outside this checkout");
});

it.each(["check-changed.ts", "dev-runner.ts", "test-cached.ts"])(
  "%s reports stale dependencies before loading its program",
  (entry) => {
    using checkout = fixture();
    checkout.write("package.json", '{"type":"module"}');
    checkout.write("pnpm-lock.yaml", lockfile);
    checkout.write(installedLockfile, lockfile.replaceAll("1.0.0", "1.1.0"));
    const files = [`scripts/${entry}`, "scripts/lib/dependency-preflight.ts"];
    if (entry === "dev-runner.ts") files.push("scripts/lib/dev-vp-launcher.ts");
    if (entry === "test-cached.ts") files.push("scripts/lib/cached-tests.ts");
    for (const file of files) {
      checkout.write(
        file,
        NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../..", file), "utf8"),
      );
    }
    const result = NodeChildProcess.spawnSync(process.execPath, [`scripts/${entry}`], {
      cwd: checkout.root,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Stale dependencies; run vp i --frozen-lockfile");
    expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
  },
);
