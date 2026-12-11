// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolve installed dependencies before loading Effect.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolve checkout paths before loading Effect.
import * as NodePath from "node:path";

function readIfPresent(path: string): string | undefined {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function workspaceEntries(lockfile: string) {
  const entries = new Map<string, string>();
  let section: string | undefined;
  let entry: string | undefined;
  for (const rawLine of lockfile.split(/\r?\n/)) {
    const line = rawLine
      .replace(/'[^']*(?:''[^']*)*'|"(?:[^"\\]|\\.)*"|(?:^|\s+)#.*$/g, (token) =>
        token.trimStart().startsWith("#") ? "" : token,
      )
      .trimEnd();
    if (!line) continue;
    if (line === "---") {
      entries.clear();
      section = undefined;
      entry = undefined;
    } else if (!line.startsWith(" ")) {
      section = /^(importers|packages|snapshots):$/.exec(line)?.[1];
      entry = undefined;
    } else if (section && /^ {2}\S/.test(line)) {
      const [, name, value] = /^ {2}(.+?):(?: (.*))?$/.exec(line) ?? [];
      if (!name) continue;
      entry = `${section}/${name.replace(/^['"]|['"]$/g, "")}`;
      entries.set(entry, value ?? "");
    } else if (entry) {
      entries.set(entry, `${entries.get(entry)}\n${line}`);
    }
  }
  return entries;
}

export function dependencyPreflightProblem(root: string): string | undefined {
  const installed = readIfPresent(NodePath.join(root, "node_modules", ".pnpm", "lock.yaml"));
  const wanted = readIfPresent(NodePath.join(root, "pnpm-lock.yaml"));
  if (installed !== undefined && wanted !== undefined) {
    const wantedEntries = workspaceEntries(wanted);
    const installedEntries = workspaceEntries(installed);
    if (
      (installedEntries.size === 0 && wantedEntries.size > 0) ||
      [...installedEntries].some(([key, value]) => wantedEntries.get(key) !== value)
    ) {
      return "pnpm-lock.yaml differs from the installed workspace lockfile";
    }
  }

  if (installed === undefined && !NodeFS.existsSync(NodePath.join(root, "pnpm-workspace.yaml")))
    return;
  const scripts = NodePath.join(root, "scripts");
  const manifest = readIfPresent(NodePath.join(scripts, "package.json"));
  if (manifest === undefined) return;
  const { dependencies }: { dependencies?: Record<string, string> } = JSON.parse(manifest);
  const windows = NodePath.sep === "\\";
  const comparablePath = (path: string) => (windows ? path.toLowerCase() : path);
  const canonicalRoot = NodeFS.realpathSync(root);
  const prefix = `${comparablePath(canonicalRoot)}${NodePath.sep}`;
  for (const [name, specifier] of Object.entries(dependencies ?? {})) {
    if (!specifier.startsWith("workspace:")) continue;
    const link = NodePath.join(scripts, "node_modules", name, "package.json");
    let target: string;
    try {
      target = NodeFS.realpathSync(link);
    } catch {
      return `scripts cannot resolve workspace dependency ${name}`;
    }
    if (!comparablePath(target).startsWith(prefix)) {
      return `workspace dependency ${name} points outside this checkout`;
    }
    // pnpm also accepts `workspace:<package>@<range>` aliases and `workspace:<relative path>`.
    const workspaceSpec = specifier.slice("workspace:".length);
    if (/^\.{1,2}(?:[/\\]|$)/.test(workspaceSpec)) {
      let expected: string | undefined;
      try {
        expected = comparablePath(
          NodeFS.realpathSync(NodePath.join(scripts, workspaceSpec, "package.json")),
        );
      } catch {
        // A missing path target cannot match the installed link.
      }
      if (comparablePath(target) !== expected) {
        return `workspace dependency ${name} links to a different package`;
      }
      continue;
    }
    const expectedName = /^((?:@[^/@]+\/)?[^/@]+)@/.exec(workspaceSpec)?.[1] ?? name;
    let linked: { name?: unknown } | undefined;
    try {
      linked = JSON.parse(NodeFS.readFileSync(target, "utf8"));
    } catch {
      // A malformed manifest cannot prove the link's identity.
    }
    if (linked?.name !== expectedName) {
      return `workspace dependency ${name} links to a different package`;
    }
  }
}

export function runDependencyPreflight(): boolean {
  const problem = dependencyPreflightProblem(NodePath.resolve(import.meta.dirname, "../.."));
  if (problem === undefined) return true;
  process.stderr.write(`Stale dependencies; run vp i --frozen-lockfile (${problem}).\n`);
  process.exitCode = 1;
  return false;
}
