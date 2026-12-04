// @effect-diagnostics nodeBuiltinImport:off - Run before workspace and third-party imports can resolve.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

function readIfPresent(path: string): string | undefined {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function workspaceLock(lockfile: string): string {
  // pnpm 12 writes a separate package-manager/config document before the workspace lock.
  return lockfile
    .replaceAll("\r\n", "\n")
    .split(/^---[ \t]*$/m)
    .at(-1)!
    .trim();
}

export function dependencyPreflightProblem(root: string): string | undefined {
  const installed = readIfPresent(NodePath.join(root, "node_modules", ".pnpm", "lock.yaml"));
  if (installed === undefined) return;
  const wanted = readIfPresent(NodePath.join(root, "pnpm-lock.yaml"));
  if (wanted !== undefined && workspaceLock(installed) !== workspaceLock(wanted)) {
    return "pnpm-lock.yaml differs from the installed workspace lockfile";
  }

  const scripts = NodePath.join(root, "scripts");
  const manifest = readIfPresent(NodePath.join(scripts, "package.json"));
  if (manifest === undefined) return;
  const { dependencies }: { dependencies?: Record<string, string> } = JSON.parse(manifest);
  for (const [name, specifier] of Object.entries(dependencies ?? {})) {
    if (!specifier.startsWith("workspace:")) continue;
    const link = NodePath.join(scripts, "node_modules", name, "package.json");
    if (!NodeFS.existsSync(link)) return `scripts cannot resolve workspace dependency ${name}`;
  }
}

export function runDependencyPreflight(): boolean {
  const problem = dependencyPreflightProblem(NodePath.resolve(import.meta.dirname, "../.."));
  if (problem === undefined) return true;
  process.stderr.write(`Stale dependencies; run vp i --frozen-lockfile (${problem}).\n`);
  process.exitCode = 1;
  return false;
}
