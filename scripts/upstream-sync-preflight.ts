#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import rules from "./sync-buckets.json" with { type: "json" };
import invariants from "./sync-invariants.json" with { type: "json" };

class SyncError extends Schema.TaggedError<SyncError, { readonly brand: unique symbol }>()(
  "SyncError",
  {
    message: Schema.String,
  },
) {}

const run = Effect.fn("upstreamSync.run")(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly env?: Record<string, string>; readonly allowedExit?: number },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, { cwd, env: options?.env, extendEnv: true }),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(child.stdout)),
          Stream.mkString(Stream.decodeText(child.stderr)),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, code };
    }),
  );
  if (result.code !== 0 && result.code !== options?.allowedExit) {
    if (result.stdout.trim()) yield* Console.error(result.stdout.trimEnd());
    if (result.stderr.trim()) yield* Console.error(result.stderr.trimEnd());
    return yield* new SyncError({ message: `${command} ${args.join(" ")} exited ${result.code}.` });
  }
  return result;
});

const git = Effect.fn("upstreamSync.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  return (yield* run(cwd, "git", ["--literal-pathspecs", ...args])).stdout;
});

const revParse = (cwd: string, ref: string) =>
  git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).pipe(
    Effect.map((output) => output.trim()),
  );

const readGitFile = Effect.fn("upstreamSync.readGitFile")(function* (
  root: string,
  commit: string,
  file: string,
) {
  if (!(yield* git(root, ["ls-tree", commit, "--", file])).trim()) return undefined;
  return yield* git(root, ["show", `${commit}:${file}`]);
});

const repoRoot = git(".", ["rev-parse", "--show-toplevel"]).pipe(
  Effect.map((output) => output.trim()),
);
const paths = (output: string) => output.split("\0").filter(Boolean);
const writeJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const upstreamRef = "upstream/main";

const bucketRules = rules.buckets.map(({ paths, ...bucket }) => ({
  ...bucket,
  paths: paths.map((pattern) => new RegExp(pattern, "u")),
}));

export const classifyPath = (path: string) =>
  bucketRules.find((bucket) => bucket.paths.some((pattern) => pattern.test(path))) ?? {
    name: "Unclassified",
    invariant: "Identify the fork behavior affected before resolving.",
    paths: [],
  };

const catalogPath = new RegExp(rules.mechanical.catalog, "u");
const marketingLocalePath = new RegExp(rules.mechanical.marketing, "u");
const docsPath = new RegExp(rules.mechanical.docs, "u");

function unionDocInterstitials(source: string) {
  const marker =
    /^<<<<<<< ours — interstitial `(file_header|file_footer)`[^\n]*\n((?:(?!^(?:<{7}|={7}|>{7}))[^\n]*\n)*)^=======\n((?:(?!^(?:<{7}|={7}|>{7}))[^\n]*\n)*)^>>>>>>> theirs — interstitial `\1`[^\n]*\n?/gmu;
  const merged = source.replaceAll(marker, (_match, _position, ours: string, theirs: string) => {
    if (ours === theirs || !theirs.trim()) return ours;
    if (!ours.trim()) return theirs;
    return `${ours.trimEnd()}\n\n${theirs.trimStart()}`;
  });
  return merged !== source && !/^(?:<{7}|={7}|>{7})(?:\s|$)/mu.test(merged) ? merged : undefined;
}

const warningSchema = Schema.fromJsonString(
  Schema.Struct({
    file: Schema.String,
    kind: Schema.String,
    entity: Schema.String,
    message: Schema.String,
    evidence: Schema.optional(Schema.Unknown),
  }),
);
const decodeWarning = Schema.decodeUnknownEffect(warningSchema);

const parseWeave = Effect.fn("upstreamSync.parseWeave")(function* (stderr: string) {
  const entities = new Map<string, string[]>();
  const warnings: Array<(typeof warningSchema)["Type"]> = [];
  let current: string[] | undefined;
  for (const line of stderr.split("\n")) {
    const file = /^weave \[(.+)\]: .*?\bCONFLICTS: \d+/u.exec(line)?.[1];
    if (file !== undefined) {
      current = [];
      entities.set(file, current);
      continue;
    }
    const entity = /^ {2}- [^`]+`(.*)`: /u.exec(line)?.[1];
    if (entity !== undefined) current?.push(entity);
    if (line.startsWith("weave-warning: ")) {
      const warning = yield* decodeWarning(line.slice("weave-warning: ".length));
      if (warning.kind === "sibling_co_change" || warning.kind === "conflict_frame_duplicate") {
        warnings.push(warning);
      }
    }
  }
  return { entities, warnings };
});

function mechanicalAction(file: string) {
  if (catalogPath.test(file)) return "union catalogs and regenerate";
  if (file === rules.mechanical.lockfile) return "take theirs and reinstall";
  if (file === rules.mechanical.budget) return "regenerate budget";
  if (rules.mechanical.keepOurs.includes(file)) return "keep ours";
  return null;
}

const inventory = Effect.fn("upstreamSync.inventory")(function* (
  root: string,
  baseRef: string,
  targetRef: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tagNamespace = "refs/upstream-sync/upstream-tags";
  yield* git(root, ["fetch", "--no-tags", "upstream", `+refs/tags/*:${tagNamespace}/*`]);
  const base = yield* revParse(root, baseRef);
  const upstream = yield* revParse(root, targetRef);
  const mergeBase = (yield* git(root, ["merge-base", base, upstream])).trim();
  const [ahead, behind] = (yield* git(root, [
    "rev-list",
    "--left-right",
    "--count",
    `${base}...${upstream}`,
  ]))
    .trim()
    .split(/\s+/u)
    .map(Number);
  const newUpstreamTags = (yield* git(root, [
    "for-each-ref",
    `--merged=${upstream}`,
    `--no-merged=${base}`,
    "--sort=version:refname",
    "--format=%(refname:strip=3)",
    tagNamespace,
  ]))
    .trim()
    .split("\n")
    .filter(Boolean);

  const driver = yield* run(root, "git", ["config", "--get", "merge.weave.driver"], {
    allowedExit: 1,
  });
  if (!driver.stdout.trim()) {
    return yield* new SyncError({ message: "Configure the weave merge driver before inventory." });
  }
  const result = yield* run(
    root,
    "git",
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", base, upstream],
    { allowedExit: 1 },
  );
  const [tree, ...files] = paths(result.stdout);
  if (tree === undefined) {
    return yield* new SyncError({ message: "git merge-tree did not return a result tree." });
  }
  const { entities, warnings } = yield* parseWeave(result.stderr);
  const warningsByFile = Map.groupBy(warnings, (warning) => warning.file);
  const sizes = new Map<string, number>();
  for (const row of paths(yield* git(root, ["ls-tree", "-rlz", tree]))) {
    const match = /^\d+ blob \S+ +(\d+)\t([\s\S]+)$/u.exec(row);
    if (match?.[2] !== undefined) sizes.set(match[2], Number(match[1]));
  }

  const conflictSet = new Set(files);
  const entries = yield* Effect.forEach(
    [...new Set([...files, ...warningsByFile.keys()])].sort(),
    Effect.fnUntraced(function* (file) {
      const { name: bucket, invariant } = classifyPath(file);
      const conflicted = conflictSet.has(file);
      let mechanical = conflicted ? mechanicalAction(file) : null;
      if (conflicted && docsPath.test(file) && sizes.has(file)) {
        const source = yield* git(root, ["show", `${tree}:${file}`]);
        if (unionDocInterstitials(source) !== undefined) mechanical = "union doc interstitials";
      }
      return {
        file,
        bucket,
        invariant,
        conflicted,
        mechanical,
        mergedBytes: sizes.get(file) ?? null,
        entities: entities.get(file) ?? [],
        warnings: warningsByFile.get(file) ?? [],
      };
    }),
  );
  const conflictsByBucket = Object.fromEntries(
    [
      ...Map.groupBy(
        entries.filter((entry) => entry.conflicted),
        (entry) => entry.bucket,
      ),
    ].map(([bucket, entries]) => [bucket, entries.length] as const),
  );
  const builderEntries = entries.filter((entry) => !entry.mechanical);
  const mdCode = (text: string) => `\`${text.replaceAll("`", "'").replaceAll("\n", " ")}\``;
  const workOrder = [
    `# Upstream sync work order: ${upstream}`,
    "",
    `${behind} behind / ${ahead} ahead; ${files.length} conflicts; ${warnings.length} weave advisories.`,
    "",
    "Sizes are merged file bytes. Clean files are listed when weave flagged them for review.",
    ...[...Map.groupBy(builderEntries, (entry) => entry.bucket)].flatMap(([bucket, group]) => [
      "",
      `## ${bucket}`,
      "",
      `Fork invariant: ${classifyPath(group[0]?.file ?? "").invariant}`,
      "",
      ...group.flatMap((entry) => [
        `- ${mdCode(entry.file)} (${entry.mergedBytes ?? "unknown"} bytes${entry.conflicted ? "" : "; clean merge"})${entry.entities.length ? `: ${entry.entities.map(mdCode).join(", ")}` : ""}`,
        ...entry.warnings.map(
          ({ kind, entity, message }) =>
            `  - ${mdCode(kind)} ${mdCode(entity)}: ${message.replaceAll("\n", " ")}`,
        ),
      ]),
    ]),
    "",
  ].join("\n");
  const output = path.join(root, ".cache", "sync", upstream);
  yield* fs.makeDirectory(output, { recursive: true });
  yield* fs.writeFileString(
    path.join(output, "inventory.json"),
    writeJson({
      base,
      upstream,
      mergeBase,
      behind,
      ahead,
      newUpstreamTags,
      conflictCount: files.length,
      conflictsByBucket,
      entries,
    }),
  );
  yield* fs.writeFileString(path.join(output, "work-order.md"), workOrder);
  yield* Console.log(
    `Upstream ${upstream} (merge base ${mergeBase.slice(0, 10)}): ${behind} behind, ${ahead} ahead, ${newUpstreamTags.length} new upstream tags.`,
    `\n${files.length} conflicts, ${warnings.length} weave advisories.`,
  );
  for (const [bucket, count] of Object.entries(conflictsByBucket)) {
    yield* Console.log(`  ${count} ${bucket}`);
  }
  yield* Console.log(`Wrote ${output}/inventory.json and work-order.md`);
});

const analyticsDoc = "docs/internals/08_product-analytics.md";
const ciPath = ".github/workflows/ci.yml";
const deployPath = ".github/workflows/deploy-relay.yml";
const migrationsDir = "apps/server/src/persistence/Migrations";
const relayMigrationsDir = "infra/relay/migrations/postgres";
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const testCall = /(?<![\w$.])(?:it|test)(?:\.[a-zA-Z_$][\w$]*)*\s*\(/gu;
const branding = /\bT3 Code\b/iu;
const telemetry = [
  {
    label: "analytics SDK",
    pattern:
      /["'](?:posthog(?:-js|-node)?|@posthog\/[^"']+|@sentry\/[^"']+|@segment\/[^"']+|analytics-node|mixpanel(?:-browser)?|@amplitude\/[^"']+|amplitude-js|@datadog\/[^"']+|dd-trace|expo-observe|@opentelemetry\/(?:exporter-[^"']+|sdk-node)|@axiomhq\/[^"']+|@vercel\/(?:analytics|speed-insights)|@rudderstack\/[^"']+)(?:\/[^"']*)?["']/iu,
  },
  {
    label: "analytics exporter",
    pattern:
      /\b(?:new\s+(?:OTLP\w+Exporter|Console(?:Span|Metric|LogRecord)Exporter|ZipkinExporter|JaegerExporter)|(?:initialize|init|create|register)(?:Analytics|Telemetry|Otel)(?:Sdk|Exporter)|(?:posthog|sentry|mixpanel|amplitude|segment)\s*\.\s*(?:init|identify|capture|track)|fetch\s*\([^;\n]*(?:analytics|telemetry|posthog|sentry|segment|mixpanel|amplitude))\b/iu,
  },
  {
    label: "analytics endpoint",
    pattern:
      /\b(?:ingest\.t3\.codes|api\.axiom\.co|(?:[a-z0-9-]+\.)+(?:posthog\.com|sentry\.io|segment\.io|mixpanel\.com|amplitude\.com|datadoghq\.com))\b/iu,
  },
];
const isBrandSource = (file: string) =>
  /^apps\/(?:(?:web|mobile|desktop)\/src\/i18n\/|marketing\/src\/)/u.test(file);
const isWorkflow = (file: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file);
const isRuntimeSource = (file: string) =>
  !testFile.test(file) &&
  /^(?:apps|infra|packages)\//u.test(file) &&
  /(?:\.[cm]?[jt]sx?|\.astro|\.svelte|\.vue|\/package\.json)$/u.test(file) &&
  !/\/(?:tests?|testkit|fixtures|__tests__)\//u.test(file);

type AddedLine = { readonly file: string; readonly line: string };
type Allowlist = ReadonlyArray<{ readonly path: string; readonly pattern: string }>;
const decodeQuotedPath = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const isAllowed = (allowlist: Allowlist, { file, line }: AddedLine) =>
  allowlist.some((entry) => entry.path === file && new RegExp(entry.pattern, "u").test(line));

const collectAddedLines = Effect.fn("upstreamSync.collectAddedLines")(function* (
  root: string,
  base: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = ["apps", "packages", "infra", ".github/workflows"];
  const checked = (file: string) =>
    isRuntimeSource(file) || isBrandSource(file) || isWorkflow(file);
  const changed = yield* git(root, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-color",
    "--unified=0",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    base,
    "--",
    ...scope,
  ]);
  const added: AddedLine[] = [];
  let file = "";
  let inHunk = false;
  for (const line of changed.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = "";
      inHunk = false;
    } else if (!inHunk && line.startsWith("+++ ")) {
      const header = line.slice(4).trimEnd();
      file = (header.startsWith('"') ? yield* decodeQuotedPath(header) : header).slice(2);
    } else if (line.startsWith("@@ ")) {
      inHunk = true;
    } else if (inHunk && line.startsWith("+") && checked(file)) {
      added.push({ file, line: line.slice(1) });
    }
  }
  const untracked = paths(
    yield* git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...scope]),
  );
  for (const file of untracked.filter(checked)) {
    const contents = yield* fs.readFileString(path.join(root, file));
    added.push(...contents.split("\n").map((line) => ({ file, line })));
  }
  return added;
});

const decodeJobs = Schema.decodeUnknownEffect(
  fromYaml(
    Schema.Struct({
      jobs: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
    }),
  ),
);
function secretReferences(value: Schema.Json): string[] {
  if (typeof value === "string") {
    return Array.from(
      value.matchAll(/\bsecrets\s*(?:\.\s*([a-z_]\w*)|\[\s*(?:['"]([a-z_]\w*)['"]\s*\])?)/giu),
      ([, dot, bracket]) => (dot ?? bracket)?.toUpperCase() ?? "(computed)",
    );
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(secretReferences) : [];
}
const decodeSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.NonEmptyString,
      prevIds: Schema.Array(Schema.NonEmptyString),
    }),
  ),
);
const historicalRelayLinks: Readonly<
  Record<
    string,
    {
      readonly id: string;
      readonly prevIds: ReadonlyArray<string>;
    }
  >
> = invariants.historicalRelaySnapshotLinks;

export const gate = Effect.fn("upstreamSync.gate")(function* (
  root: string,
  baseRef: string,
  targetRef: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) => fs.readFileString(path.join(root, file));
  const base = yield* revParse(root, baseRef);
  const upstream = yield* revParse(root, targetRef);
  const forkPoint = (yield* git(root, ["merge-base", base, upstream])).trim();
  const added = yield* collectAddedLines(root, base);

  const checks = [
    [
      "Zero telemetry",
      Effect.gen(function* () {
        const violations = added
          .filter(
            (entry) =>
              isRuntimeSource(entry.file) && !isAllowed(invariants.telemetryAllowlist, entry),
          )
          .flatMap(({ file, line }) =>
            telemetry
              .filter(({ pattern }) => pattern.test(line))
              .map(({ label }) => `${file}: new ${label}`),
          );
        const doc = yield* read(analyticsDoc);
        if (!/\bS2Code sends no background product analytics\b/iu.test(doc)) {
          violations.push(`${analyticsDoc}: missing the zero-telemetry rule`);
        }
        return violations;
      }),
    ],
    [
      "Branding",
      Effect.sync(() =>
        added
          .filter(
            (entry) =>
              isBrandSource(entry.file) &&
              branding.test(entry.line) &&
              !isAllowed(invariants.brandingAllowlist, entry),
          )
          .map(({ file }) => `${file}: new T3 Code copy`),
      ),
    ],
    [
      "Fork symbols and migration registration",
      Effect.gen(function* () {
        const violations: string[] = [];
        for (const { path: file, pattern, name } of invariants.requiredSymbols) {
          if (
            !(yield* fs.exists(path.join(root, file))) ||
            !new RegExp(pattern, "u").test(yield* read(file))
          ) {
            violations.push(`${file}: missing ${name}`);
          }
        }
        return violations;
      }),
    ],
    [
      "Fork tests",
      Effect.gen(function* () {
        const files = paths(
          yield* git(root, [
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            "--diff-filter=A",
            forkPoint,
            base,
          ]),
        ).filter((file) => testFile.test(file));
        const violations: string[] = [];
        for (const file of files) {
          if (!(yield* fs.exists(path.join(root, file)))) {
            violations.push(`${file}: deleted`);
            continue;
          }
          const before =
            (yield* git(root, ["show", `${base}:${file}`])).match(testCall)?.length ?? 0;
          const after = (yield* read(file)).match(testCall)?.length ?? 0;
          if (after < before)
            violations.push(`${file}: test count dropped from ${before} to ${after}`);
        }
        if (violations.length === 0)
          yield* Console.log(`  Compared ${files.length} fork test files.`);
        return violations;
      }),
    ],
    [
      "Workflows",
      Effect.gen(function* () {
        const { jobs } = yield* decodeJobs(yield* read(ciPath));
        const violations = invariants.requiredCiJobs
          .filter((job) => !Object.hasOwn(jobs, job))
          .map((job) => `${ciPath}: missing fork job ${job}`);
        if ((yield* git(root, ["show", `${base}:${deployPath}`])) !== (yield* read(deployPath))) {
          violations.push(`${deployPath}: differs from ${baseRef}`);
        }
        const changedWorkflows = new Set(added.map(({ file }) => file).filter(isWorkflow));
        for (const file of changedWorkflows) {
          const before = yield* readGitFile(root, base, file);
          const previous = before === undefined ? undefined : (yield* decodeJobs(before)).jobs;
          const current = file === ciPath ? jobs : (yield* decodeJobs(yield* read(file))).jobs;
          for (const [jobName, job] of Object.entries(current)) {
            const oldJob = previous?.[jobName];
            const allowed = new Set([
              ...invariants.workflowSecretAllowlist,
              ...secretReferences(oldJob ?? null),
            ]);
            for (const secret of secretReferences(job)) {
              if (!allowed.has(secret)) {
                violations.push(`${file}: ${jobName} has disallowed secret reference ${secret}`);
              }
            }
            if (job.secrets === "inherit" && oldJob?.secrets !== "inherit") {
              violations.push(`${file}: ${jobName} adds secrets: inherit`);
            }
          }
        }
        return violations;
      }),
    ],
    [
      "Server migration numbering",
      Effect.gen(function* () {
        const ids = (yield* fs.readDirectory(path.join(root, migrationsDir)))
          .flatMap((file) =>
            /^\d+_.+\.ts$/u.test(file) && !testFile.test(file) ? [Number(file.split("_")[0])] : [],
          )
          .sort((left, right) => left - right);
        const violations: string[] = [];
        if (ids.length === 0) violations.push(`${migrationsDir}: no numbered migrations`);
        for (const [index, id] of ids.entries()) {
          if (id === index + 1) continue;
          violations.push(`${migrationsDir}: expected migration ${index + 1}, found ${id}`);
          break;
        }
        return violations;
      }),
    ],
    [
      "Relay migration snapshot chain",
      Effect.gen(function* () {
        const dirs = (yield* fs.readDirectory(path.join(root, relayMigrationsDir)))
          .filter((dir) => /^\d{14}_/u.test(dir))
          .sort();
        const violations: string[] = [];
        let prevId = "00000000-0000-0000-0000-000000000000";
        const seen = new Set([prevId]);
        let knownLinks = 0;
        if (dirs.length === 0) violations.push(`${relayMigrationsDir}: no snapshots`);
        for (const dir of dirs) {
          const file = `${relayMigrationsDir}/${dir}/snapshot.json`;
          const snapshot = yield* decodeSnapshot(yield* read(file));
          const historical = historicalRelayLinks[dir];
          const matchesHistory =
            historical?.id === snapshot.id &&
            historical.prevIds.length === snapshot.prevIds.length &&
            snapshot.prevIds.every((id, index) => id === historical.prevIds[index] && seen.has(id));
          const linear = snapshot.prevIds.length === 1 && snapshot.prevIds[0] === prevId;
          if (seen.has(snapshot.id) || (!linear && !matchesHistory)) {
            violations.push(`${file}: expected a unique snapshot continuing ${prevId}`);
          }
          if (!linear && matchesHistory) knownLinks++;
          prevId = snapshot.id;
          seen.add(prevId);
        }
        if (knownLinks)
          yield* Console.log(
            `  Allowed ${knownLinks} exact links from the historical relay fork and rejoin.`,
          );
        return violations;
      }),
    ],
  ] as const;

  const failed: string[] = [];
  for (const [name, check] of checks) {
    const violations = yield* Effect.catch(check, (error) => Effect.succeed([error.message]));
    yield* Console.log(`${violations.length ? "FAIL" : "PASS"} ${name}`);
    for (const violation of new Set(violations)) yield* Console.log(`  ${violation}`);
    if (violations.length) failed.push(name);
  }
  return failed;
});

const catalogSchema = Schema.Record(Schema.String, Schema.Json);
const decodeCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(catalogSchema));
type Catalog = typeof catalogSchema.Type;

export function unionCatalog(
  ours: Catalog,
  theirs: Catalog,
  baseEnglish: Catalog,
  theirEnglish: Catalog,
): Catalog {
  const keepOurs = Object.entries(ours).filter(([key]) => {
    const upstreamChangedEnglish =
      Object.hasOwn(theirEnglish, key) &&
      JSON.stringify(theirEnglish[key]) !== JSON.stringify(baseEnglish[key]);
    return !Object.hasOwn(theirs, key) || !upstreamChangedEnglish;
  });
  return { ...theirs, ...Object.fromEntries(keepOurs) };
}

const unmergedFiles = (root: string) =>
  git(root, ["diff", "--name-only", "--diff-filter=U", "-z"]).pipe(Effect.map(paths));

const resolveCatalogs = Effect.fn("upstreamSync.resolveCatalogs")(function* (
  root: string,
  app: string,
  files: ReadonlyArray<string>,
  commits: { ours: string; theirs: string; ancestor: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = `${app}/src/i18n/translations`;
  const english = `${dir}/en.json`;
  const readAt = Effect.fn("upstreamSync.readCatalogAt")(function* (commit: string, file: string) {
    const source = yield* readGitFile(root, commit, file);
    return source === undefined ? {} : yield* decodeCatalog(source);
  });
  const baseEnglish = yield* readAt(commits.ancestor, english);
  const theirEnglish = yield* readAt(commits.theirs, english);
  for (const file of files) {
    const ours = yield* readAt(commits.ours, file);
    const theirs = yield* readAt(commits.theirs, file);
    yield* fs.writeFileString(
      path.join(root, file),
      writeJson(unionCatalog(ours, theirs, baseEnglish, theirEnglish)),
    );
  }
  yield* run(path.join(root, app), "vp", ["run", "i18n:generate"]);
  yield* git(root, ["add", "--", dir]);
  yield* Console.log(`Staged ${app} catalogs (union and i18n:generate).`);
});

const resolveMechanical = Effect.fn("upstreamSync.resolveMechanical")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mergeHead = yield* run(
    root,
    "git",
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD^{commit}"],
    { allowedExit: 1 },
  );
  if (mergeHead.code !== 0) {
    return yield* new SyncError({ message: "resolve-mechanical requires a merge in progress." });
  }
  const ours = yield* revParse(root, "HEAD");
  const theirs = mergeHead.stdout.trim();
  const ancestor = (yield* git(root, ["merge-base", ours, theirs])).trim();
  const files = yield* unmergedFiles(root);
  for (const file of files) {
    if (rules.mechanical.keepOurs.includes(file)) {
      yield* git(root, ["checkout", "--ours", "--", file]);
      yield* git(root, ["add", "--", file]);
      yield* Console.log(`Staged ${file} (kept ours).`);
    } else if (marketingLocalePath.test(file)) {
      yield* Console.log(`Manual: ${file} (marketing locale).`);
    } else if (docsPath.test(file)) {
      const fullPath = path.join(root, file);
      if (!(yield* fs.exists(fullPath))) continue;
      const merged = unionDocInterstitials(yield* fs.readFileString(fullPath));
      if (merged === undefined) continue;
      yield* fs.writeFileString(fullPath, merged);
      yield* git(root, ["add", "--", file]);
      yield* Console.log(`Staged ${file} (unioned doc interstitials).`);
    }
  }

  const lockfile = rules.mechanical.lockfile;
  if (files.includes(lockfile)) {
    const installInput =
      /(?:^|\/)package\.json$|^patches\/|^pnpm-workspace\.yaml$|^\.pnpmfile\.cjs$/u;
    if (files.some((file) => installInput.test(file))) {
      yield* Console.log(`Deferred ${lockfile}: resolve package manifests and patches first.`);
    } else {
      yield* git(root, ["checkout", "--theirs", "--", lockfile]);
      yield* run(root, "vp", ["i", "--offline", "--no-frozen-lockfile"]);
      yield* git(root, ["add", "--", lockfile]);
      yield* Console.log(`Staged ${lockfile} (theirs, then offline install).`);
    }
  }

  for (const app of ["apps/web", "apps/mobile"]) {
    const catalogs = files.filter((file) => file.startsWith(`${app}/`) && catalogPath.test(file));
    if (!catalogs.length) continue;
    const hasConflictedSource = files.some(
      (file) =>
        (file.startsWith(`${app}/src/`) ||
          file.startsWith("packages/client-runtime/src/") ||
          file.startsWith("packages/shared/src/")) &&
        /\.[jt]sx?$/u.test(file) &&
        !testFile.test(file),
    );
    if (hasConflictedSource || files.includes(`${app}/gt.config.json`)) {
      yield* Console.log(`Deferred ${app} catalogs: resolve i18n source conflicts first.`);
    } else {
      yield* resolveCatalogs(root, app, catalogs, { ours, theirs, ancestor });
    }
  }

  const budget = rules.mechanical.budget;
  if (files.includes(budget)) {
    const remaining = (yield* unmergedFiles(root)).filter((file) => file !== budget);
    if (remaining.length) {
      yield* Console.log(
        `Deferred ${budget}: resolve the remaining conflicts before measuring context.`,
      );
    } else {
      yield* git(root, ["checkout", "--ours", "--", budget]);
      yield* run(
        root,
        "vp",
        [
          "test",
          "run",
          "apps/server/src/provider/AgentContextBudget.test.ts",
          "--maxWorkers=4",
          "-t",
          "agent context matches the committed budget",
        ],
        { env: { S2CODE_REGENERATE_AGENT_CONTEXT_BUDGET: "true" } },
      );
      yield* git(root, ["add", "--", budget]);
      yield* Console.log(`Staged ${budget} (measured agent context).`);
    }
  }
  const left = yield* unmergedFiles(root);
  yield* Console.log(`${left.length} unresolved files remain.`);
});

const command = Command.make("upstream-sync-preflight").pipe(
  Command.withDescription(
    "Inventory an upstream merge, resolve mechanical conflicts, and check fork invariants.",
  ),
  Command.withSharedFlags({
    base: Flag.String("base").pipe(Flag.withDefault("origin/main")),
  }),
);
const upstreamFlag = Flag.String("upstream").pipe(Flag.withDefault(upstreamRef));
const inventoryCommand = Command.make("inventory", { upstream: upstreamFlag }, ({ upstream }) =>
  Effect.gen(function* () {
    const { base } = yield* command;
    yield* inventory(yield* repoRoot, base, upstream);
  }),
);
const mechanicalCommand = Command.make("resolve-mechanical", {}, () =>
  repoRoot.pipe(Effect.flatMap(resolveMechanical)),
);
const gateCommand = Command.make("gate", { upstream: upstreamFlag }, ({ upstream }) =>
  Effect.gen(function* () {
    const { base } = yield* command;
    const failed = yield* gate(yield* repoRoot, base, upstream);
    if (failed.length) {
      return yield* new SyncError({ message: `${failed.length} fork-invariant checks failed.` });
    }
  }),
);

if (import.meta.main) {
  Command.run(
    command.pipe(Command.withSubcommands([inventoryCommand, mechanicalCommand, gateCommand])),
    {
      version: "0.0.0",
    },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
