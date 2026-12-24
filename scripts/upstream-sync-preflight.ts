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
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import ts from "typescript-legacy";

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

const mergeHead = Effect.fn("upstreamSync.mergeHead")(function* (root: string) {
  const result = yield* run(
    root,
    "git",
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD^{commit}"],
    { allowedExit: 1 },
  );
  return result.stdout.trim() || undefined;
});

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

const simulateMerge = Effect.fn("upstreamSync.simulateMerge")(function* (
  root: string,
  ours: string,
  theirs: string,
  config: readonly string[] = [],
) {
  const result = yield* run(
    root,
    "git",
    [...config, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs],
    { allowedExit: 1 },
  );
  const [tree, ...conflicts] = paths(result.stdout);
  if (tree === undefined) {
    return yield* new SyncError({ message: "git merge-tree did not return a result tree." });
  }
  return { tree, conflicts, stderr: result.stderr };
});

const compareLineMerge = Effect.fn("upstreamSync.compareLineMerge")(function* (
  root: string,
  ours: string,
  theirs: string,
  weave: { tree: string; conflicts: ReadonlyArray<string> },
) {
  // Let Git select the same three inputs for weave and diff3, including renamed and added files.
  // merge-file writes to Git's temporary %A; comparing trees keeps the comparison byte-exact.
  const line = yield* simulateMerge(root, ours, theirs, [
    "-c",
    "merge.weave.driver=git merge-file --diff3 %A %O %B",
  ]);
  const conflicts = new Set(weave.conflicts);
  const lineConflicts = new Set(line.conflicts);
  const different = yield* changeNames(root, weave.tree, line.tree);
  return new Map(
    [...new Set([...different, ...lineConflicts])]
      .filter((file) => !conflicts.has(file))
      .map((file) => [
        file,
        lineConflicts.has(file) ? "line merge conflicts" : "clean line merge differs",
      ]),
  );
});

const weaveDriver = (root: string) =>
  run(root, "git", ["config", "--get", "merge.weave.driver"], { allowedExit: 1 }).pipe(
    Effect.map(({ stdout }) => stdout.trim()),
  );

const inventory = Effect.fn("upstreamSync.inventory")(function* (
  root: string,
  baseRef: string,
  targetRef: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tagNamespace = "refs/upstream-sync/upstream-tags";
  yield* git(root, [
    "fetch",
    "--no-tags",
    "upstream",
    "+refs/heads/main:refs/remotes/upstream/main",
    `+refs/tags/*:${tagNamespace}/*`,
  ]);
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

  if (!(yield* weaveDriver(root))) {
    return yield* new SyncError({ message: "Configure the weave merge driver before inventory." });
  }
  const weave = yield* simulateMerge(root, base, upstream);
  const { tree, conflicts: files } = weave;
  const divergent = yield* compareLineMerge(root, base, upstream, weave);
  const { entities, warnings } = yield* parseWeave(weave.stderr);
  const warningsByFile = Map.groupBy(warnings, (warning) => warning.file);
  const sizes = new Map<string, number>();
  for (const row of paths(yield* git(root, ["ls-tree", "-rlz", tree]))) {
    const match = /^\d+ blob \S+ +(\d+)\t([\s\S]+)$/u.exec(row);
    if (match?.[2] !== undefined) sizes.set(match[2], Number(match[1]));
  }

  const conflictSet = new Set(files);
  const entries = [...new Set([...files, ...warningsByFile.keys(), ...divergent.keys()])]
    .sort()
    .map((file) => {
      const { name: bucket, invariant } = classifyPath(file);
      const conflicted = conflictSet.has(file);
      return {
        file,
        bucket,
        invariant,
        conflicted,
        mechanical: conflicted ? mechanicalAction(file) : null,
        mergedBytes: sizes.get(file) ?? null,
        entities: entities.get(file) ?? [],
        warnings: warningsByFile.get(file) ?? [],
        weaveDivergent: divergent.get(file) ?? null,
      };
    });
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
    `${behind} behind / ${ahead} ahead; ${files.length} conflicts; ${warnings.length} weave advisories; ${divergent.size} weave-divergent.`,
    "",
    "Sizes are merged file bytes. Review clean files with weave warnings or a divergent line merge.",
    ...[...Map.groupBy(builderEntries, (entry) => entry.bucket)].flatMap(([bucket, group]) => [
      "",
      `## ${bucket}`,
      "",
      `Fork invariant: ${classifyPath(group[0]?.file ?? "").invariant}`,
      "",
      ...group.flatMap((entry) => [
        `- ${mdCode(entry.file)} (${entry.mergedBytes ?? "unknown"} bytes${entry.conflicted ? "" : "; clean merge"})${entry.entities.length ? `: ${entry.entities.map(mdCode).join(", ")}` : ""}`,
        ...(entry.weaveDivergent ? [`  - weave-divergent: review (${entry.weaveDivergent})`] : []),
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
    `\n${files.length} conflicts, ${warnings.length} weave advisories, ${divergent.size} weave-divergent.`,
  );
  for (const [bucket, count] of Object.entries(conflictsByBucket)) {
    yield* Console.log(`  ${count} ${bucket}`);
  }
  yield* Console.log(`Wrote ${output}/inventory.json and work-order.md`);
});

const analyticsDoc = "docs/internals/08_product-analytics.md";
const workflowDir = ".github/workflows";
const ciPath = `${workflowDir}/ci.yml`;
const deployPath = `${workflowDir}/deploy-relay.yml`;
const unlimitedTunnelUsersSecret = "RELAY_UNLIMITED_TUNNEL_USER_IDS";
const clerkJwtAudienceBinding = "      CLERK_JWT_AUDIENCE: ${{ vars.CLERK_JWT_AUDIENCE }}\n";
const clerkCliOAuthClientIdBinding =
  "      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: ${{ vars.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID }}\n";
const clerkOAuthDeployBindings = clerkJwtAudienceBinding + clerkCliOAuthClientIdBinding;
const unlimitedTunnelUsersStepBinding = `          ${unlimitedTunnelUsersSecret}: \${{ secrets.${unlimitedTunnelUsersSecret} }}\n`;
const preflightStepWithoutUnlimitedUsers =
  "      - name: Verify fork relay ownership configuration\n        env:\n";
const preflightStepWithUnlimitedUsers =
  preflightStepWithoutUnlimitedUsers + unlimitedTunnelUsersStepBinding;
const deployStepWithoutUnlimitedUsers =
  "      - name: Deploy production relay stage\n        run: vp run --filter t3code-relay deploy --stage prod --yes --no-input ${{ inputs.force && '--force' || '' }}\n        env:\n";
const deployStepWithUnlimitedUsers =
  deployStepWithoutUnlimitedUsers + unlimitedTunnelUsersStepBinding;
const withoutAllowedForkDeployBindings = (source: string) =>
  source
    .replace(preflightStepWithUnlimitedUsers, preflightStepWithoutUnlimitedUsers)
    .replace(deployStepWithUnlimitedUsers, deployStepWithoutUnlimitedUsers)
    .replace(clerkOAuthDeployBindings, clerkJwtAudienceBinding);
const migrationsDir = "apps/server/src/persistence/Migrations";
const relayMigrationsDir = "infra/relay/migrations/postgres";
const testFile =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.(?:sh|py)$|Test\.(?:kt|java)$|(?:^|\/)[Tt]ests\/(?!(?:[^/]+\/)*(?:[Ff]ixtures?\/|[^/]*[Ff]ixtures?\.swift$)).+\.swift$)/u;
const swiftTest =
  /@Test\b(?:\s*(?:\(\)\s*)?(?:(?:@\w+(?:\(\))?|\w+)\s+)*?func\s+(?<name>\w+)\s*\()?|\bfunc\s+(?<legacyName>test\w*)\s*\(/gu;

function swiftTestEntries(source: string) {
  const tokens = /@\w+\s*\(|"(?:\\.|[^"\\])*"|[()]/gsu;
  let declarations = "";
  let start = 0;
  let depth = 0;
  for (const { 0: token, index } of source.matchAll(tokens)) {
    if (token.startsWith("@")) {
      if (depth === 0) {
        const end = index + token.length;
        declarations += source.slice(start, end);
        start = end;
      }
      depth += 1;
    } else if (depth > 0 && token === "(") {
      depth += 1;
    } else if (depth > 0 && token === ")") {
      depth -= 1;
      if (depth === 0) start = index;
    }
  }
  return Array.from(
    (declarations + source.slice(start)).matchAll(swiftTest),
    ({ groups }) => groups?.name ?? groups?.legacyName,
  );
}

const conditionalTestFactories = new Set(["skipIf", "runIf"]);

function callPath(callee: ts.Expression, aliases: ReadonlyMap<string, string[]>): string[] {
  if (ts.isIdentifier(callee)) return aliases.get(callee.text) ?? [callee.text];
  if (ts.isCallExpression(callee)) {
    const path = callPath(callee.expression, aliases);
    return conditionalTestFactories.has(path.at(-1) ?? "") ? path : [];
  }
  if (!ts.isPropertyAccessExpression(callee)) return [];
  const receiver = callPath(callee.expression, aliases);
  return receiver.length === 0 ? [] : [...receiver, callee.name.text];
}

/**
 * `emptySuites` collects named `describe` blocks whose callback makes no call at all, which
 * Vitest fails. Any call counts, so registrations this extractor cannot see never look empty.
 */
function scriptTestEntries(file: string, source: string, emptySuites?: string[]) {
  const entries: Array<string | undefined> = [];
  const aliases = new Map<string, string[]>();
  function visit(node: ts.Node, scopes: readonly string[]) {
    let emptySuite: string | undefined;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0
    ) {
      let initializer = node.initializer;
      while (
        ts.isParenthesizedExpression(initializer) ||
        ts.isAsExpression(initializer) ||
        ts.isSatisfiesExpression(initializer)
      ) {
        initializer = initializer.expression;
      }
      const path = ts.isCallExpression(initializer) ? callPath(initializer, aliases) : [];
      if (path.length > 0) aliases.set(node.name.text, path);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const aliasedTest = ts.isIdentifier(callee) && aliases.has(callee.text);
      const factory = ts.isCallExpression(callee)
        ? callee.expression
        : ts.isTaggedTemplateExpression(callee)
          ? callee.tag
          : undefined;
      const [name, ...modifiers] = callPath(factory ?? callee, aliases);
      const title = node.arguments[0];
      const literal = title && ts.isStringLiteralLike(title) ? title.text : undefined;
      // A driver's replay suite registers all its fixture cases in one call.
      if (name === "itRunsReplayFixtures" && modifiers.length === 0 && literal !== undefined) {
        entries.push(JSON.stringify([...scopes, `itRunsReplayFixtures(${literal})`]));
      }
      const modifier = modifiers.at(-1) ?? "";
      const usesFactory =
        modifier === "each" || modifier === "for" || conditionalTestFactories.has(modifier);
      if ((factory !== undefined || aliasedTest) === usesFactory && !modifiers.includes("layer")) {
        if (name === "describe" && literal !== undefined) {
          scopes = [...scopes, literal];
          const callback = node.arguments.at(-1);
          if (callback && ts.isFunctionLike(callback) && !containsCall(callback)) {
            emptySuite = JSON.stringify(scopes);
          }
        }
        if (name === "it" || name === "test") {
          entries.push(literal === undefined ? undefined : JSON.stringify([...scopes, literal]));
        }
      }
    }
    if (emptySuite !== undefined) emptySuites?.push(emptySuite);
    ts.forEachChild(node, (child) => visit(child, scopes));
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true), []);
  return entries;
}

function containsCall(node: ts.Node): boolean {
  return (
    ts.forEachChild(node, (child) => ts.isCallExpression(child) || containsCall(child)) === true
  );
}

function emptySuiteCounts(file: string, source: string) {
  const emptySuites: string[] = [];
  if (/\.[cm]?[jt]sx?$/u.test(file)) scriptTestEntries(file, source, emptySuites);
  return Map.groupBy(emptySuites, (suite) => suite);
}

function testEntries(file: string, source: string) {
  if (/\.[cm]?[jt]sx?$/u.test(file)) return scriptTestEntries(file, source);
  if (file.endsWith(".swift")) return swiftTestEntries(source);
  const pattern = file.endsWith(".sh")
    ? /^\s*(?<name>(?:assert_\w+|test_\w+)[^\S\n]+[^\r\n]*)/gmu
    : file.endsWith(".py")
      ? /^\s*def (?<name>test_\w+)\s*\(/gmu
      : /@Test\b/gu;
  return Array.from(source.matchAll(pattern), ({ groups }) => groups?.name);
}

function requiredTests(
  file: string,
  original: string,
  ancestor: string | undefined,
  upstream: string | undefined,
) {
  const forkGroups = Map.groupBy(testEntries(file, original), (name) => name);
  const ancestorGroups = Map.groupBy(testEntries(file, ancestor ?? ""), (name) => name);
  const upstreamGroups = Map.groupBy(testEntries(file, upstream ?? ""), (name) => name);
  const required = new Map<string | undefined, number>();
  for (const name of new Set([...forkGroups.keys(), ...upstreamGroups.keys()])) {
    const forkCount = forkGroups.get(name)?.length ?? 0;
    const ancestorCount = ancestorGroups.get(name)?.length ?? 0;
    const upstreamCount = upstreamGroups.get(name)?.length ?? 0;
    const added = Math.max(0, upstreamCount - Math.max(forkCount, ancestorCount));
    // Unnamed removals cannot be attributed to the same test in a diverged fork file.
    const retired =
      name !== undefined || original === ancestor
        ? Math.max(0, Math.min(forkCount, ancestorCount) - upstreamCount)
        : 0;
    required.set(name, forkCount + added - retired);
  }
  return required;
}
const branding = /\bT3 Code\b/iu;
// User docs may still name upstream, the `t3_*` tool family, and the workflow `T3` global.
const bareProductName =
  /(?<![Uu]pstream )\bT3\b(?!(?: ?(?:Code|CODE|Connect|Chat|Watch|threads?|tools?|MCP)|-delegated)\b)/u;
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
const nativeAnalytics =
  /^\s*(?:@?import\s+|#import\s*[<"])(?:(?:Sentry|FirebaseAnalytics|PostHog|Mixpanel|Segment|AmplitudeSwift|Datadog\w*|OpenTelemetryProtocolExporter)\b|(?:io\.(?:sentry|opentelemetry\.exporter)|com\.(?:posthog|segment|mixpanel|amplitude|datadog|google\.firebase\.analytics))\b)|["'](?:io\.(?:sentry:|opentelemetry:opentelemetry-exporter-)|com\.(?:posthog|segment|mixpanel|amplitude|datadog):|com\.google\.firebase:firebase-analytics\b|Sentry["']|FirebaseAnalytics["'])/iu;
const isNativeSource = (file: string) =>
  /^(?:apps\/mobile\/|packages\/[^/]+-native\/Sources\/).*\.(?:swift|m|mm|h|java|kt|kts|gradle|podspec|pbxproj)$/u.test(
    file,
  );
const isBrandSource = (file: string) =>
  /^apps\/(?:web|mobile|desktop|marketing)\/src\/.+\.(?:[jt]sx?|json|astro|mdx?)$/u.test(file) ||
  /^packages\/(?:shared|client-runtime)\/src\/.+\.[jt]sx?$/u.test(file) ||
  /^docs\/(?:README\.md$|user\/.+\.mdx?$)/u.test(file);
const isWorkflow = (file: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file);
const isRuntimeSource = (file: string) =>
  !testFile.test(file) &&
  /^(?:apps|infra|packages)\//u.test(file) &&
  (/(?:\.[cm]?[jt]sx?|\.astro|\.svelte|\.vue|\/package\.json)$/u.test(file) ||
    isNativeSource(file)) &&
  !/\/(?:tests?|testkit|fixtures|__tests__)\//u.test(file);

type AddedLine = { readonly file: string; readonly line: string };
type Allowlist = ReadonlyArray<{ readonly path: string; readonly pattern: string }>;
const decodeQuotedPath = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const isAllowed = (allowlist: Allowlist, { file, line }: AddedLine) =>
  allowlist.some((entry) => entry.path === file && new RegExp(entry.pattern, "u").test(line));

function disallowedBranding({ file, line }: AddedLine) {
  for (const entry of invariants.brandingAllowlist) {
    if (entry.path === file) line = line.replace(new RegExp(entry.pattern, "gu"), " ");
  }
  if (branding.test(line)) return "T3 Code copy";
  if (file.startsWith("docs/user/") && bareProductName.test(line)) {
    return "bare T3 product name";
  }
  return undefined;
}

const collectAddedLines = Effect.fn("upstreamSync.collectAddedLines")(function* (
  root: string,
  base: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = ["apps", "packages", "infra", workflowDir, "docs/README.md", "docs/user"];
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

const decodeWorkflow = Schema.decodeUnknownEffect(
  fromYaml(
    Schema.StructWithRest(
      Schema.Struct({ jobs: Schema.Record(Schema.String, Schema.JsonObject) }),
      [Schema.JsonObject],
    ),
  ),
);
function secretReferences(value: Schema.Json): string[] {
  if (typeof value === "string") {
    const references = Array.from(
      value.matchAll(/\bsecrets\s*(?:\.\s*([a-z_]\w*)|\[\s*(?:['"]([a-z_]\w*)['"]\s*\])?)/giu),
      ([, dot, bracket]) => (dot ?? bracket)?.toUpperCase() ?? "(computed)",
    );
    if (/\btoJSON\s*\(\s*secrets\s*\)/iu.test(value)) references.push("toJSON(secrets)");
    return references;
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(secretReferences) : [];
}

function stepCommands(job: Schema.JsonObject | undefined) {
  if (!Array.isArray(job?.steps)) return [];
  return job.steps.flatMap((step: Schema.Json) =>
    step && typeof step === "object" && "run" in step && typeof step.run === "string"
      ? step.run.split("\n").map((line) => line.trim())
      : [],
  );
}

const workflowRenames = Effect.fn("upstreamSync.workflowRenames")(function* (
  root: string,
  base: string,
) {
  const fields = paths(
    yield* git(root, ["diff", "-M", "--name-status", "-z", base, "--", workflowDir]),
  );
  const renamedFrom = new Map<string, string>();
  for (let index = 0; index < fields.length; index += 2) {
    const [status, from, to] = fields.slice(index, index + 3);
    if (status?.startsWith("R") && from !== undefined && to !== undefined) {
      if (isWorkflow(from) && isWorkflow(to)) renamedFrom.set(to, from);
      index += 1;
    }
  }
  return renamedFrom;
});

const changeNames = (root: string, ...revisions: string[]) =>
  git(root, ["diff", "--name-only", "-z", "--no-renames", ...revisions, "--"]).pipe(
    Effect.map(paths),
  );

/** Without `name`, upstream's deletion of the whole file; with it, one case whose behavior upstream replaced. */
type TestDeletion = { readonly path: string; readonly name?: string; readonly reason: string };
type TestRenames = Readonly<Record<string, Readonly<Record<string, string>>>>;
/** A test file that followed an upstream directory move; its cases are checked at the destination. */
type TestMoves = Readonly<Record<string, string>>;

const checkForkTests = Effect.fn("upstreamSync.checkForkTests")(function* (
  root: string,
  base: string,
  upstream: string,
  forkPoint: string,
  deletions: ReadonlyArray<TestDeletion>,
  renames: TestRenames,
  moves: TestMoves,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const included = yield* run(root, "git", ["merge-base", "--is-ancestor", upstream, "HEAD"], {
    allowedExit: 1,
  });
  const mergingTarget = included.code === 0 || (yield* mergeHead(root)) === upstream;
  const baseline = paths(yield* git(root, ["ls-tree", "-r", "-z", "--name-only", base])).filter(
    (file) => !file.startsWith(".repos/") && testFile.test(file),
  );
  const changed = new Set(yield* changeNames(root, base));
  const incoming = new Set(mergingTarget ? yield* changeNames(root, forkPoint, upstream) : []);
  const candidates = baseline.filter((file) => changed.has(file) || incoming.has(file));
  const violations: string[] = [];
  const baselineFiles = new Set(baseline);
  // A completed move's source has left the baseline and its target joined it; only check active ones.
  const activeMoves = Object.entries(moves).filter(([file]) => baselineFiles.has(file));
  const moveTargets = activeMoves.map(([, target]) => target);
  for (const [file, target] of activeMoves) {
    if (!testFile.test(target))
      violations.push(`${file}: move target ${target} is not a test file`);
    else if (baselineFiles.has(target)) {
      violations.push(`${file}: move target ${target} is already a baseline test file`);
    } else if (moveTargets.filter((other) => other === target).length > 1) {
      violations.push(`${file}: move target ${target} is the target of more than one move`);
    }
  }
  for (const file of candidates) {
    const fileRenames = Object.hasOwn(renames, file) ? renames[file] : undefined;
    const target = Object.hasOwn(moves, file) ? moves[file]! : file;
    const upstreamSource =
      mergingTarget || fileRenames ? yield* readGitFile(root, upstream, target) : undefined;
    const original = yield* git(root, ["show", `${base}:${file}`]);
    const ancestor = incoming.has(file) ? yield* readGitFile(root, forkPoint, file) : undefined;
    const upstreamDeleted = incoming.has(file) && upstreamSource === undefined;
    const fullPath = path.join(root, target);
    if (!(yield* fs.exists(fullPath))) {
      if (upstreamDeleted) {
        if (original === ancestor) continue;
        const exception = deletions.find(({ path, name }) => path === file && name === undefined);
        if (exception) {
          yield* Console.log(`  Allowed upstream deletion ${file}: ${exception.reason}`);
          continue;
        }
      }
      violations.push(`${file}: deleted`);
      continue;
    }
    const candidateSource = yield* fs.readFileString(fullPath);
    const candidate = Map.groupBy(testEntries(file, candidateSource), (name) => name);
    // A suite left with no test fails the whole file in Vitest, which counting tests cannot see.
    const knownEmpty = [
      emptySuiteCounts(file, original),
      emptySuiteCounts(target, upstreamSource ?? ""),
    ];
    for (const [suite, copies] of emptySuiteCounts(target, candidateSource)) {
      if (copies.length > Math.max(...knownEmpty.map((counts) => counts.get(suite)?.length ?? 0))) {
        violations.push(`${target}: ${suite} registers no tests`);
      }
    }
    // Upstream deleting a fork-modified file retires none of its cases, as deleting it would not.
    const required =
      upstreamDeleted && original !== ancestor
        ? requiredTests(file, original, undefined, undefined)
        : requiredTests(file, original, ancestor, incoming.has(file) ? upstreamSource : undefined);
    const forkCases = Map.groupBy(testEntries(file, original), (name) => name);
    const upstreamCases = Map.groupBy(testEntries(file, upstreamSource ?? ""), (name) => name);
    const usedDestinations = new Map<string, number>();
    for (const [name, expected] of required) {
      const found = candidate.get(name)?.length ?? 0;
      if (found < expected) {
        const retirement =
          name !== undefined && incoming.has(file)
            ? deletions.find((entry) => entry.path === file && entry.name === name)
            : undefined;
        const baselineCount = forkCases.get(name)?.length ?? 0;
        // Retires one fork case upstream replaced; a case upstream still declares stays required.
        if (
          retirement &&
          baselineCount > 0 &&
          (upstreamCases.get(name)?.length ?? 0) === 0 &&
          baselineCount - found === 1
        ) {
          yield* Console.log(`  Allowed retired case ${file} ${name}: ${retirement.reason}`);
          continue;
        }
        const destination =
          name !== undefined && fileRenames && Object.hasOwn(fileRenames, name)
            ? fileRenames[name]
            : undefined;
        if (
          destination !== undefined &&
          expected - found === 1 &&
          baselineCount > found &&
          (upstreamCases.get(name)?.length ?? 0) <= found &&
          !upstreamCases.has(destination)
        ) {
          const reserved =
            Math.max(required.get(destination) ?? 0, forkCases.get(destination)?.length ?? 0) +
            (usedDestinations.get(destination) ?? 0);
          if ((candidate.get(destination)?.length ?? 0) > reserved) {
            usedDestinations.set(destination, (usedDestinations.get(destination) ?? 0) + 1);
            yield* Console.log(`  Allowed renamed case ${file} ${name}: ${destination}`);
            continue;
          }
        }
        violations.push(`${file}: ${name ?? "(unnamed)"} expected ${expected}, found ${found}`);
      }
    }
  }
  yield* Console.log(
    `  Protected ${baseline.length} baseline test files; compared ${candidates.length} affected files${mergingTarget ? " with the pinned upstream target" : " (fork baseline audit)"}.`,
  );
  return violations;
});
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
  deletions: ReadonlyArray<TestDeletion> = invariants.forkTestDeletions,
  renames: TestRenames = invariants.forkTestRenames,
  moves: TestMoves = invariants.forkTestMoves,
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
          .flatMap(({ file, line }) => [
            ...telemetry
              .filter(({ pattern }) => pattern.test(line))
              .map(({ label }) => `${file}: new ${label}`),
            ...(isNativeSource(file) && nativeAnalytics.test(line)
              ? [`${file}: new native analytics SDK`]
              : []),
          ]);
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
        added.flatMap((entry) => {
          const kind =
            isBrandSource(entry.file) && !testFile.test(entry.file)
              ? disallowedBranding(entry)
              : undefined;
          return kind === undefined ? [] : [`${entry.file}: new ${kind}`];
        }),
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
    ["Fork tests", checkForkTests(root, base, upstream, forkPoint, deletions, renames, moves)],
    [
      "Workflows",
      Effect.gen(function* () {
        const workflows = new Set(yield* fs.readDirectory(path.join(root, workflowDir)));
        const violations = invariants.requiredWorkflows
          .filter((file) => !workflows.has(file))
          .map((file) => `${workflowDir}/${file}: missing required workflow`);
        for (const file of workflows) {
          if (
            /\.ya?ml$/u.test(file) &&
            invariants.forbiddenWorkflows.includes(file.replace(/\.ya?ml$/u, ""))
          ) {
            violations.push(`${workflowDir}/${file}: restored upstream-only workflow`);
          }
        }
        const ci = yield* decodeWorkflow(yield* read(ciPath));
        for (const job of Object.keys(ci.jobs)) {
          if (!invariants.allowedCiJobs.includes(job)) {
            violations.push(`${ciPath}: unexpected job ${job}`);
          }
        }
        for (const [job, required] of Object.entries(invariants.requiredCiSteps)) {
          if (!Object.hasOwn(ci.jobs, job)) {
            violations.push(`${ciPath}: missing fork job ${job}`);
            continue;
          }
          const commands = stepCommands(ci.jobs[job]);
          for (const command of required) {
            if (!commands.includes(command))
              violations.push(`${ciPath}: ${job} is missing: ${command}`);
          }
        }
        if (workflows.has("deploy-relay.yml")) {
          const currentDeploy = yield* read(deployPath);
          if (
            !currentDeploy.includes(preflightStepWithUnlimitedUsers) ||
            !currentDeploy.includes(deployStepWithUnlimitedUsers)
          ) {
            violations.push(`${deployPath}: missing step-scoped unlimited tunnel user bindings`);
          }
          if (!currentDeploy.includes(clerkOAuthDeployBindings)) {
            violations.push(`${deployPath}: missing Clerk CLI OAuth client ID binding`);
          }
          const baseDeploy = yield* git(root, ["show", `${base}:${deployPath}`]);
          if (
            withoutAllowedForkDeployBindings(baseDeploy) !==
            withoutAllowedForkDeployBindings(currentDeploy)
          ) {
            violations.push(`${deployPath}: differs from ${baseRef}`);
          }
        }
        const changedWorkflows = new Set(added.map(({ file }) => file).filter(isWorkflow));
        const renamedFrom = changedWorkflows.size
          ? yield* workflowRenames(root, base)
          : new Map<string, string>();
        for (const file of changedWorkflows) {
          const before = yield* readGitFile(root, base, renamedFrom.get(file) ?? file);
          const { jobs: oldJobs, ...oldFields } =
            before === undefined ? { jobs: undefined } : yield* decodeWorkflow(before);
          const { jobs, ...fields } =
            file === ciPath ? ci : yield* decodeWorkflow(yield* read(file));
          const checkSecrets = (
            location: string,
            value: Schema.Json,
            oldValue: Schema.Json,
            extraAllowed: ReadonlyArray<string> = [],
          ) => {
            const allowed = new Set([
              ...invariants.workflowSecretAllowlist,
              ...extraAllowed,
              ...secretReferences(oldValue),
            ]);
            for (const secret of secretReferences(value)) {
              if (!allowed.has(secret))
                violations.push(`${file}: ${location} has disallowed secret reference ${secret}`);
            }
          };
          checkSecrets("workflow", fields, oldFields);
          for (const [jobName, job] of Object.entries(jobs)) {
            const oldJob = oldJobs?.[jobName];
            checkSecrets(
              jobName,
              job,
              oldJob ?? null,
              file === deployPath && jobName === "deploy_relay" ? [unlimitedTunnelUsersSecret] : [],
            );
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
        const isMigrationDir = (dir: string) => /^\d{14}_/u.test(dir);
        const baseline = paths(
          yield* git(root, ["ls-tree", "-z", "--name-only", `${base}:${relayMigrationsDir}`]),
        ).filter(isMigrationDir);
        const dirs = (yield* fs.readDirectory(path.join(root, relayMigrationsDir)))
          .filter(isMigrationDir)
          .sort();
        const current = new Set(dirs);
        const baselineDirs = new Set(baseline);
        const violations: string[] = [];
        for (const dir of baseline) {
          if (!current.has(dir))
            violations.push(`${relayMigrationsDir}/${dir}: deleted baseline migration`);
        }
        let prevId = "00000000-0000-0000-0000-000000000000";
        const seen = new Set([prevId]);
        let knownLinks = 0;
        if (dirs.length === 0) violations.push(`${relayMigrationsDir}: no snapshots`);
        for (const dir of dirs) {
          const file = `${relayMigrationsDir}/${dir}/snapshot.json`;
          const snapshot = yield* decodeSnapshot(yield* read(file));
          if (baselineDirs.has(dir)) {
            const original = yield* decodeSnapshot(yield* git(root, ["show", `${base}:${file}`]));
            if (snapshot.id !== original.id)
              violations.push(`${file}: changed baseline snapshot ID ${original.id}`);
          }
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
const sameTranslation = Schema.toEquivalence(Schema.UndefinedOr(Schema.Json));
const translation = (catalog: Catalog, key: string) =>
  Object.hasOwn(catalog, key) ? catalog[key] : undefined;

export function unionCatalog(
  ours: Catalog,
  theirs: Catalog,
  ancestor: Catalog,
  baseEnglish: Catalog,
  theirEnglish: Catalog,
): Catalog {
  const keys = new Set([...Object.keys(ours), ...Object.keys(theirs)]);
  return Object.fromEntries(
    [...keys].flatMap((key) => {
      const before = translation(ancestor, key);
      const oursValue = translation(ours, key);
      const theirsValue = translation(theirs, key);
      const takeTheirs =
        sameTranslation(oursValue, before) ||
        (!sameTranslation(theirsValue, before) &&
          !sameTranslation(translation(theirEnglish, key), translation(baseEnglish, key)));
      const value = takeTheirs ? theirsValue : oursValue;
      return value === undefined ? [] : [[key, value] as const];
    }),
  );
}

const readCatalogFiles = Effect.fn("upstreamSync.readCatalogFiles")(function* (
  root: string,
  dir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const catalogs = new Map<string, string>();
  for (const name of (yield* fs.readDirectory(path.join(root, dir))).sort()) {
    const file = `${dir}/${name}`;
    if (catalogPath.test(file)) catalogs.set(file, yield* fs.readFileString(path.join(root, file)));
  }
  return catalogs;
});

const decodeBudget = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number)),
);

const printBudget = Effect.fn("upstreamSync.printBudget")(function* (
  before: string,
  after: string,
) {
  const oldBudget = yield* decodeBudget(before);
  const newBudget = yield* decodeBudget(after);
  for (const metric of new Set([...Object.keys(oldBudget), ...Object.keys(newBudget)])) {
    yield* Console.log(
      `  ${metric}: ${oldBudget[metric] ?? "absent"} -> ${newBudget[metric] ?? "absent"} bytes`,
    );
  }
});

const unmergedFiles = (root: string) =>
  git(root, ["diff", "--name-only", "--diff-filter=U", "-z"]).pipe(Effect.map(paths));

const reportWeaveReview = Effect.fn("upstreamSync.reportWeaveReview")(function* (
  root: string,
  ours: string,
  theirs: string,
) {
  if (!(yield* weaveDriver(root))) return;
  const weave = yield* simulateMerge(root, ours, theirs);
  const divergent = yield* compareLineMerge(root, ours, theirs, weave);
  for (const [file, reason] of divergent) {
    yield* Console.log(`${file}: weave-divergent: review (${reason}).`);
  }
});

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
  const forkFiles = paths(
    yield* git(root, ["ls-tree", "-rz", "--name-only", commits.ours, "--", dir]),
  );
  const protectedKeys = new Map<string, string[]>();
  for (const file of new Set([...forkFiles.filter((file) => catalogPath.test(file)), ...files])) {
    const ours = yield* readAt(commits.ours, file);
    const theirs = yield* readAt(commits.theirs, file);
    const ancestor = yield* readAt(commits.ancestor, file);
    const forkOnly = Object.keys(ours).filter(
      (key) => !Object.hasOwn(ancestor, key) && !Object.hasOwn(theirs, key),
    );
    if (forkOnly.length) protectedKeys.set(file, forkOnly);
    if (files.includes(file)) {
      yield* fs.writeFileString(
        path.join(root, file),
        writeJson(unionCatalog(ours, theirs, ancestor, baseEnglish, theirEnglish)),
      );
    }
  }
  const before = yield* readCatalogFiles(root, dir);
  yield* run(path.join(root, app), "vp", ["run", "i18n:generate"]);
  const after = yield* readCatalogFiles(root, dir);
  const lost: string[] = [];
  const forkEnglishKeys = protectedKeys.get(english) ?? [];
  for (const file of new Set([...protectedKeys.keys(), ...after.keys()])) {
    const keys = new Set([...forkEnglishKeys, ...(protectedKeys.get(file) ?? [])]);
    if (!keys.size) continue;
    const contents = after.get(file);
    const generated =
      contents === undefined
        ? {}
        : yield* Effect.orElseSucceed(decodeCatalog(contents), () => undefined);
    if (generated === undefined) {
      lost.push(`${file}: invalid generated catalog`);
      continue;
    }
    for (const key of keys) {
      if (!Object.hasOwn(generated, key)) lost.push(`${file}: missing fork-only key ${key}`);
    }
  }
  if (lost.length) {
    for (const file of new Set([...before.keys(), ...after.keys()])) {
      const original = before.get(file);
      if (original === after.get(file)) continue;
      const fullPath = path.join(root, file);
      if (original === undefined) yield* fs.remove(fullPath);
      else yield* fs.writeFileString(fullPath, original);
    }
    for (const loss of lost) yield* Console.error(loss);
    return yield* new SyncError({
      message: `${app} catalog regeneration failed validation. Verify intentional source removals before staging manually.`,
    });
  }
  const generatedChanges = [...after.keys()].filter((file) => before.get(file) !== after.get(file));
  yield* git(root, ["add", "--", ...new Set([...files, ...generatedChanges])]);
  yield* Console.log(`Staged ${app} catalogs (union and i18n:generate).`);
});

const resolveMechanical = Effect.fn("upstreamSync.resolveMechanical")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const theirs = yield* mergeHead(root);
  if (theirs === undefined) {
    return yield* new SyncError({ message: "resolve-mechanical requires a merge in progress." });
  }
  const ours = yield* revParse(root, "HEAD");
  yield* reportWeaveReview(root, ours, theirs).pipe(
    Effect.catch((error) => Console.warn(`Could not check weave divergence: ${error.message}`)),
  );
  const ancestor = (yield* git(root, ["merge-base", ours, theirs])).trim();
  const files = yield* unmergedFiles(root);
  for (const file of files) {
    if (rules.mechanical.keepOurs.includes(file)) {
      yield* git(root, ["checkout", "--ours", "--", file]);
      yield* git(root, ["add", "--", file]);
      yield* Console.log(`Staged ${file} (kept ours).`);
    } else if (marketingLocalePath.test(file)) {
      yield* Console.log(`Manual: ${file} (marketing locale).`);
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
      yield* run(root, "vp", ["i", "--offline", "--no-frozen-lockfile", "--ignore-scripts"]);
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
      const budgetPath = path.join(root, budget);
      const before = yield* fs.readFileString(budgetPath);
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
      yield* printBudget(before, yield* fs.readFileString(budgetPath));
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
