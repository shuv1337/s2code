// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off globalDate:off extendsNativeError:off -- Guarded release CLI boundary; publishing is reachable only with explicit CI execution.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import {
  CLI_ARCHIVE_PLATFORM_KEYS,
  cliArchiveFileName,
  cliArchiveLegacyFileName,
  cliArchivePreviousFileName,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import {
  FORK_RELEASE_REPOSITORY,
  FORK_RELEASE_INDEX_BRANCH,
  publishAtomicReleaseIndex,
  FORK_DESKTOP_MATRIX,
  FORK_NPM_PACKAGES,
  forkNpmPublishingReady,
  MAC_RELEASE_CREDENTIALS,
  windowsSigningCredentials,
  RELEASE_CREDENTIAL_VARIABLES,
  releaseSigningPolicy,
  resolveForkConnectReleaseConfig,
  resolveForkReleaseVersion,
  forkReleasePlan,
  forkReleaseBody,
  forkReleaseTitle,
  requiredDesktopAssets,
  assertForkNpmSet,
  assertForkNpmManifest,
  forkReleaseIndex,
  forkPromotionPlan,
  publishForkReleaseSequence,
  type ForkReleasePlan,
  type NpmCheck,
} from "./lib/fork-release.ts";
import { releasePackageFiles } from "./lib/tagged-source-version.ts";
import { parseUpdateManifest, serializeUpdateManifest } from "./lib/update-manifest.ts";
const FS = NodeFS;
const Path = NodePath;
const URL = NodeURL;
const Crypto = NodeCrypto;
const CP = NodeChildProcess;
const { isAllowedForkPublishRef } = NodeModule.createRequire(import.meta.url)(
  "../.github/scripts/check-nightly-release.cjs",
) as {
  isAllowedForkPublishRef: (ref: string | undefined, defaultBranch: string | undefined) => boolean;
};

export function releaseCommandError(
  command: string,
  args: string[],
  cause: unknown,
  stderr?: string,
) {
  const failure = cause as { status?: unknown; code?: unknown; stderr?: unknown };
  const text =
    stderr ??
    (typeof failure?.stderr === "string"
      ? failure.stderr
      : Buffer.isBuffer(failure?.stderr)
        ? failure.stderr.toString("utf8")
        : "");
  const http = /\b(?:HTTP[\s/:]*|E)(\d{3})\b/i.exec(text)?.[1];
  const exit = failure?.status ?? failure?.code ?? "unknown";
  return new Error(
    `${command} ${args.map((arg) => JSON.stringify(arg)).join(" ")} failed (exit ${String(exit)}${http ? `; HTTP ${http}` : ""}).`,
  );
}
// Node's 1 MiB default overflows (ENOBUFS) on output that grows with the release history.
const COMMAND_MAX_BUFFER = 256 * 1024 * 1024;
const run = (command: string, args: string[], cwd?: string) => {
  try {
    return CP.execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: COMMAND_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw releaseCommandError(command, args, error);
  }
};
/** A failed command; `stderr` stays out of the message so logs never carry response bodies. */
class CommandError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr: string) {
    super(message);
    this.stderr = stderr;
  }
}
const runAsync = (command: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    CP.execFile(
      command,
      args,
      { encoding: "utf8", maxBuffer: COMMAND_MAX_BUFFER },
      (error, _stdout, stderr) => {
        if (error)
          reject(
            new CommandError(releaseCommandError(command, args, error, stderr).message, stderr),
          );
        else resolve();
      },
    );
  });
const releaseFetch: typeof fetch = async (input, init) => {
  try {
    return await fetch(input, init);
  } catch {
    throw new Error(`${init?.method ?? "GET"} ${String(input)} failed (network error).`);
  }
};
const digest = (file: string, algorithm = "sha256", encoding: "hex" | "base64" = "hex") =>
  Crypto.createHash(algorithm).update(FS.readFileSync(file)).digest(encoding);
const writeJson = (file: string, value: unknown) =>
  FS.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const readPlan = () => {
  const value = JSON.parse(FS.readFileSync("release-plan.json", "utf8")) as ForkReleasePlan;
  return forkReleasePlan(value);
};
function assertCi() {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_REPOSITORY !== FORK_RELEASE_REPOSITORY ||
    !process.env.GITHUB_WORKFLOW_REF?.startsWith(
      `${FORK_RELEASE_REPOSITORY}/.github/workflows/release.yml@`,
    )
  )
    throw new Error("Only the fork's canonical release.yml may publish.");
  if (!isAllowedForkPublishRef(process.env.GITHUB_REF, process.env.GITHUB_DEFAULT_BRANCH))
    throw new Error("Publication requires the default branch.");
}
function assertPublishContext(npm: boolean) {
  assertCi();
  if (!process.argv.includes("--execute"))
    throw new Error("Publication requires explicit --execute in the protected workflow.");
  if (!npm) return;
  if (
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    !process.env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  )
    throw new Error("GitHub-hosted OIDC with id-token: write is required.");
  if (!forkNpmPublishingReady(process.env))
    throw new Error(
      "FORK_NPM_TRUSTED_PUBLISHING_READY must attest the shuv2code trusted publisher, including publish and dist-tag permissions for release.yml. It is not an authentication test.",
    );
  if (process.env.NPM_TOKEN || process.env.NODE_AUTH_TOKEN)
    throw new Error("Use OIDC, not inherited npm publish tokens.");
}

export function prepareForkAssets(
  plan: ForkReleasePlan,
  directory: string,
  /** What promote-only later checks npm against: exactly these launcher bytes. */
  npmPackages: ReadonlyArray<{ name: string; integrity: string }> = [],
) {
  // A Windows build that failed after uploading its CLI archive leaves that archive behind.
  if (!plan.windows)
    for (const key of CLI_ARCHIVE_PLATFORM_KEYS.filter((key) => key.startsWith("win32-")))
      for (const name of [
        cliArchiveFileName(plan.version, key),
        cliArchiveLegacyFileName(plan.version, key),
        cliArchivePreviousFileName(plan.version, key),
      ])
        FS.rmSync(Path.join(directory, name), { force: true });
  const names = FS.readdirSync(directory);
  const desktops = requiredDesktopAssets(plan.version, names, plan.windows);
  for (const name of plan.cliAssets)
    if (!names.includes(name)) throw new Error(`Missing required CLI archive: ${name}`);
  // Keep aliases for installs from before the archive rename; remove after that transition ends.
  for (let index = 0; index < plan.cliAssets.length; index++) {
    for (const aliases of [plan.cliPreviousAssets, plan.cliLegacyAssets])
      FS.copyFileSync(
        Path.join(directory, plan.cliAssets[index]!),
        Path.join(directory, aliases[index]!),
      );
  }
  if (
    plan.channel === "preview" &&
    names.some((name) => name.endsWith(".yml") || name.endsWith(".blockmap"))
  )
    throw new Error("Preview releases cannot carry automatic updater metadata.");
  if (plan.channel !== "preview") {
    const prefix = plan.channel === "stable" ? "latest" : "nightly";
    for (const [platform, primary, output] of [
      ["mac", `${prefix}-mac.yml`, `${prefix}-mac.yml`],
      ...(plan.windows ? [["win", `${prefix}-win-x64.yml`, `${prefix}.yml`]] : []),
    ]) {
      const first = Path.join(directory, primary!);
      // An unsigned platform has no feed in the plan. Older packaging may
      // still produce a manifest; discard it if present instead of renaming.
      if (plan.feedAssets.includes(output!)) {
        const manifest = parseUpdateManifest(FS.readFileSync(first, "utf8"), primary!, platform!);
        FS.writeFileSync(
          Path.join(directory, output!),
          serializeUpdateManifest(manifest, { platformLabel: platform! }),
        );
      }
      if (primary !== output || !plan.feedAssets.includes(output!))
        FS.rmSync(first, { force: true });
    }
    for (const name of plan.feedAssets) {
      const manifest = parseUpdateManifest(
        FS.readFileSync(Path.join(directory, name), "utf8"),
        name,
        "fork",
      );
      if (manifest.version !== plan.version) throw new Error("Updater manifest version mismatch.");
      for (const file of manifest.files) {
        if (
          !desktops.includes(file.url) ||
          file.size !== FS.statSync(Path.join(directory, file.url)).size ||
          file.sha512 !== digest(Path.join(directory, file.url), "sha512", "base64")
        )
          throw new Error("Updater manifest references wrong, missing or changed release bytes.");
      }
      const required = name.includes("-mac")
        ? desktops.filter((file) => file.endsWith(".zip"))
        : name.includes("-linux")
          ? desktops.filter(
              (file) =>
                file.endsWith(".AppImage") &&
                (name.includes("arm64") ? file.includes("-arm64.") : !file.includes("-arm64.")),
            )
          : desktops.filter((file) => file.endsWith(".exe"));
      if (required.some((file) => !manifest.files.some((entry) => entry.url === file)))
        throw new Error("Updater manifest is missing an architecture.");
    }
    if (
      FS.readdirSync(directory).some(
        (name) => name.endsWith(".yml") && !plan.feedAssets.includes(name),
      )
    )
      throw new Error("Wrong-channel updater metadata was produced.");
    // Blockmaps only serve differential updates, so a platform without a feed
    // has no use for them. Their extension identifies the platform.
    const strandedBlocks = [
      ...(plan.signing.mac ? [] : [".dmg.blockmap", ".zip.blockmap"]),
      ...(plan.signing.win ? [] : [".exe.blockmap"]),
    ];
    for (const name of FS.readdirSync(directory))
      if (strandedBlocks.some((suffix) => name.endsWith(suffix)))
        FS.unlinkSync(Path.join(directory, name));
  }
  const payloads = [
    ...desktops,
    ...plan.cliAssets,
    ...plan.cliLegacyAssets,
    ...plan.cliPreviousAssets,
    ...FS.readdirSync(directory).filter((name) => name.endsWith(".blockmap")),
  ];
  FS.writeFileSync(
    Path.join(directory, "SHA256SUMS"),
    payloads
      .sort()
      .map((name) => `${digest(Path.join(directory, name))}  ${name}\n`)
      .join(""),
  );
  writeJson(Path.join(directory, "release.json"), {
    ...plan,
    npmPackages,
    signing: { ...plan.signing, linux: "checksum-only" },
  });
  return [...payloads, "SHA256SUMS", "release.json", ...plan.feedAssets];
}

/** The launcher must pin exactly the CLI archives this release uploads. */
export function inspectForkNpmPackages(directory: string, plan: ForkReleasePlan, assets: string) {
  const tarballs = FORK_NPM_PACKAGES.map((name) => Path.join(directory, `${name}.tgz`));
  const manifests = tarballs.map(
    (file) => JSON.parse(run("tar", ["-xOf", file, "package/package.json"])) as unknown,
  );
  const checked = assertForkNpmSet(manifests, plan.version);
  const released = plan.cliAssets
    .map((archive) => `${digest(Path.join(assets, archive))}  ${archive}`)
    .sort();
  for (const file of tarballs) {
    const checksums = JSON.parse(run("tar", ["-xOf", file, "package/checksums.json"])) as Record<
      string,
      { archive: string; sha256: string }
    >;
    const pinned = Object.values(checksums)
      .map((entry) => `${entry.sha256}  ${entry.archive}`)
      .sort();
    if (pinned.join("\n") !== released.join("\n"))
      throw new Error("The launcher's checksums.json does not match this release's CLI archives.");
  }
  return tarballs.map((file, index) => ({
    file,
    manifest: checked[index]!,
    integrity: `sha512-${digest(file, "sha512", "base64")}`,
  }));
}

// Only tests shorten the wait; CI keeps the real cadence.
const configuredPollMs = Number(process.env.FORK_RELEASE_NPM_POLL_MS);
const NPM_POLL_MS =
  Number.isFinite(configuredPollMs) && configuredPollMs > 0 ? configuredPollMs : 15_000;
/**
 * Attempts cover the budget at the normal fifteen-second cadence, so a shorter
 * interval makes the same number of polls finish sooner rather than multiplying
 * them.
 */
const pollsWithin = (budgetMs: number) => Math.max(1, Math.ceil(budgetMs / 15_000));
/**
 * A version npm holds for review stays hidden for many minutes, so this is a short
 * look, not a wait: an unseen version is reported pending and promoted later.
 */
const NPM_VISIBLE_POLLS = pollsWithin(3 * 60_000);
/** Registry propagation for a dist-tag write, or one answer that did not arrive. */
const NPM_TAG_POLLS = pollsWithin(60_000);

/** Release-list reads before concluding a tag has no release; about fifteen seconds. */
const RELEASE_LIST_POLLS = 4;
const RELEASE_LIST_POLL_MS = Math.min(5_000, NPM_POLL_MS);
/** A registry answer that says nothing about the package, so it can be retried. */
class TransientRegistryError extends Error {}
/** The poll budget ran out without an answer. */
class RegistryExhaustedError extends Error {
  /** The last attempt's registry failure, when it had one. */
  readonly lastFailure: string | undefined;
  /** Whether any attempt got a real answer rather than a failure. */
  readonly answered: boolean;
  constructor(message: string, lastFailure: string | undefined, answered: boolean) {
    super(message);
    this.lastFailure = lastFailure;
    this.answered = answered;
  }
}
/** GET a registry endpoint, separating "no answer" from a real verdict. */
async function registryFetch(url: string) {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new TransientRegistryError(`GET ${url} failed (network error or timeout).`);
  }
  if (response.status === 429 || response.status >= 500)
    throw new TransientRegistryError(`GET ${url} failed (HTTP ${response.status}).`);
  return response;
}
/**
 * Poll the registry until `read` answers. `undefined` means "not yet", and a
 * transient failure counts as "not yet" except that exhausting the budget
 * reports it. Every other failure throws at once, so an integrity or allowlist
 * violation still fails the release immediately.
 */
async function pollRegistry<T>(input: {
  readonly attempts: number;
  readonly read: () => Promise<T | undefined>;
  readonly exhausted: string;
}): Promise<T> {
  let transient: string | undefined;
  let answered = false;
  for (let attempt = 1; attempt <= input.attempts; attempt++) {
    try {
      const answer = await input.read();
      if (answer !== undefined) return answer;
      transient = undefined;
      answered = true;
    } catch (error) {
      if (!(error instanceof TransientRegistryError)) throw error;
      transient = error.message;
    }
    if (attempt === input.attempts) break;
    await Effect.runPromise(Effect.sleep(Duration.millis(NPM_POLL_MS)));
  }
  throw new RegistryExhaustedError(
    transient ? `${input.exhausted} Last registry failure: ${transient}` : input.exhausted,
    transient,
    answered,
  );
}
/** Whether npm serves the version, which must be exactly the launcher bytes `integrity` names. */
async function registryVersion(name: string, version: string, integrity: string) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const response = await registryFetch(url);
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`GET ${url} failed (HTTP ${response.status}).`);
  const value = (await response.json()) as { dist?: { integrity?: string } };
  assertForkNpmManifest(value, version);
  if (value.dist?.integrity !== integrity)
    throw new Error(
      `npm serves ${name}@${version} with bytes other than the release's immutable package bytes; it is never promoted or republished. Rerun publish only against the same run's build artifacts, or use a new version.`,
    );
  return true;
}
/** Every registry read polls, so a registry that did not answer is never read as "absent". */
const npmPublished = (name: string, version: string, integrity: string) =>
  pollRegistry({
    attempts: NPM_TAG_POLLS,
    read: async () => ({ published: await registryVersion(name, version, integrity) }),
    exhausted: `The npm registry did not answer for ${name}@${version}.`,
  }).then((answer) => answer.published);
/**
 * A short look for the version. A version npm still reviews answers 404; a
 * registry that answered nothing but errors is a failed check, not a review.
 */
async function npmVisible(name: string, version: string, integrity: string): Promise<NpmCheck> {
  try {
    await pollRegistry({
      attempts: NPM_VISIBLE_POLLS,
      read: async () => (await registryVersion(name, version, integrity)) || undefined,
      exhausted: `npm does not show ${name}@${version} yet.`,
    });
    return { status: "visible" };
  } catch (error) {
    if (!(error instanceof RegistryExhaustedError)) throw error;
    console.log(error.message);
    return error.answered || !error.lastFailure
      ? { status: "pending" }
      : { status: "failed", error: error.lastFailure };
  }
}
/** The first package that is not visible decides what the run reports. */
const combineChecks = (checks: ReadonlyArray<NpmCheck>): NpmCheck =>
  checks.find((check) => check.status === "failed") ??
  checks.find((check) => check.status === "pending") ?? { status: "visible" };
async function readTags(name: string) {
  // `/<name>/dist-tags` would be read as a version named "dist-tags".
  const url = `https://registry.npmjs.org/-/package/${encodeURIComponent(name)}/dist-tags`;
  const answer = await pollRegistry({
    attempts: NPM_TAG_POLLS,
    read: async () => {
      const response = await registryFetch(url);
      // A name nobody has published answers 404 unscoped and 401 scoped on
      // this unauthenticated public GET. Neither is an ownership or
      // readiness check.
      if (response.status === 404 || response.status === 401)
        return { tags: {} as Record<string, string> };
      if (!response.ok) throw new Error(`GET ${url} failed (HTTP ${response.status}).`);
      return { tags: (await response.json()) as Record<string, string> };
    },
    exhausted: `The npm registry did not answer dist-tags for ${name}.`,
  });
  return answer.tags;
}
type Promotion = Pick<ForkReleasePlan, "version" | "distTag" | "distTags">;
async function assertTagNotBackwards(name: string, promotion: Promotion) {
  const tags = await readTags(name);
  if (
    tags[promotion.distTag] &&
    compareSemverVersions(tags[promotion.distTag]!, promotion.version) > 0
  )
    throw new Error("Refusing to move a fork release/dist-tag backwards.");
  return tags;
}
async function promoteTags(name: string, promotion: Promotion, read?: Record<string, string>) {
  const tags = read ?? (await assertTagNotBackwards(name, promotion));
  for (const tag of promotion.distTags) {
    if (tags[tag] === promotion.version) continue;
    // The channel tag refuses to move backwards above; an alias such as
    // nightly's `latest` yields to a newer published version instead of
    // failing a release that is otherwise complete.
    if (
      tag !== promotion.distTag &&
      tags[tag] &&
      compareSemverVersions(tags[tag]!, promotion.version) > 0
    ) {
      console.log(`Leaving ${name}@${tag} on ${tags[tag]}; it is newer than ${promotion.version}.`);
      continue;
    }
    await runAsync("npm", ["dist-tag", "add", `${name}@${promotion.version}`, tag]);
    await pollRegistry({
      attempts: NPM_TAG_POLLS,
      read: async () => ((await readTags(name))[tag] === promotion.version ? true : undefined),
      exhausted: "Fork dist-tag promotion is not yet verifiable; rerun the promotion.",
    });
  }
}
type NpmStatus = "skipped" | Exclude<NpmCheck, { status: "visible" }> | { status: "promoted" };
/** One line for the log, the run summary and the step outputs the Discord post reads. */
function reportNpm(result: NpmStatus, promotion: Promotion) {
  const spec = `${FORK_NPM_PACKAGES.join(", ")}@${promotion.version}`;
  const status = result === "skipped" ? result : result.status;
  const promote = `gh workflow run release.yml --ref main -f promote_version=${promotion.version}`;
  // Workflow commands and step outputs are line-based.
  const error =
    result !== "skipped" && result.status === "failed" ? result.error.replace(/\s+/g, " ") : "";
  const line =
    status === "pending"
      ? `npm pending review: ${spec} is published, but npm does not show it yet, so the dist-tags stay on the previous version. Once npm shows it, run: ${promote}`
      : status === "failed"
        ? `npm check failed: the registry answered only errors for ${spec}, so the dist-tags stay on the previous version. Last error: ${error} Once the registry answers, run: ${promote}`
        : status === "promoted"
          ? `npm: ${spec} is on ${promotion.distTags.join(", ")}.`
          : "npm: not published (FORK_NPM_TRUSTED_PUBLISHING_READY is not true).";
  console.log(status === "pending" || status === "failed" ? `::warning::${line}` : line);
  if (process.env.GITHUB_OUTPUT)
    FS.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `npm=${status}\n${error ? `npm_error=${error}\n` : ""}`,
    );
  if (process.env.GITHUB_STEP_SUMMARY)
    FS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}
/** Move the dist-tags of a version an earlier run published; builds and uploads nothing. */
async function promotePublished(version: string) {
  assertPublishContext(true);
  const promotion = forkPromotionPlan(version);
  // The launcher downloads from the release, and the tags endpoint never returns drafts.
  const release = JSON.parse(
    run("gh", [
      "api",
      `repos/${FORK_RELEASE_REPOSITORY}/releases/tags/${promotion.tag}`,
      "--jq",
      '{draft, manifest: ([.assets[] | select(.name == "release.json") | .id][0])} | tojson',
    ]),
  ) as { draft: boolean; manifest: number | null };
  if (release.draft !== false || typeof release.manifest !== "number")
    throw new Error(`Release ${promotion.tag} is not a public fork release.`);
  // Only the exact launcher bytes this release recorded may be promoted.
  const recorded = (
    JSON.parse(
      run("gh", [
        "api",
        "-H",
        "Accept: application/octet-stream",
        `repos/${FORK_RELEASE_REPOSITORY}/releases/assets/${release.manifest}`,
      ]),
    ) as { npmPackages?: unknown }
  ).npmPackages;
  const packages = FORK_NPM_PACKAGES.map((name) => {
    const entry = (Array.isArray(recorded) ? recorded : []).find(
      (item: { name?: unknown }) => item?.name === name,
    ) as { integrity?: unknown } | undefined;
    if (typeof entry?.integrity !== "string" || !entry.integrity.startsWith("sha512-"))
      throw new Error(
        `Release ${promotion.tag} recorded no ${name} launcher bytes, so it published nothing to npm that could be promoted.`,
      );
    return { name, integrity: entry.integrity };
  });
  const tags = [];
  const checks = [];
  for (const pkg of packages) {
    tags.push(await assertTagNotBackwards(pkg.name, promotion));
    checks.push(await npmVisible(pkg.name, version, pkg.integrity));
  }
  const check = combineChecks(checks);
  if (check.status !== "visible") return reportNpm(check, promotion);
  for (const [index, pkg] of packages.entries())
    await promoteTags(pkg.name, promotion, tags[index]);
  reportNpm({ status: "promoted" }, promotion);
}
async function publishPrepared(plan: ForkReleasePlan) {
  assertPublishContext(plan.npm);
  if (run("git", ["rev-parse", "HEAD"]) !== plan.sha)
    throw new Error("Publisher checkout differs from the resolved source.");
  const assets = "prepared/release-assets";
  // Before shaping, which adds alias copies of the archives the launcher pins.
  const packages = plan.npm ? inspectForkNpmPackages("prepared/npm-packages", plan, assets) : [];
  prepareForkAssets(
    plan,
    assets,
    packages.map((pkg) => ({ name: pkg.manifest.name, integrity: pkg.integrity })),
  );
  // Shaping copies every CLI archive twice; show the disk that publishing starts from.
  console.log(CP.spawnSync("df", ["-h", "/"], { encoding: "utf8" }).stdout ?? "");
  const names = FS.readdirSync(assets);
  if (plan.npm) for (const pkg of packages) await assertTagNotBackwards(pkg.manifest.name, plan);
  const gh = (...args: string[]) => run("gh", args);
  const verifyTag = async (required: boolean) => {
    const response = await releaseFetch(
      `https://api.github.com/repos/${FORK_RELEASE_REPOSITORY}/commits/${plan.tag}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.GH_TOKEN}`,
          Accept: "application/vnd.github+json",
        },
        signal: AbortSignal.timeout(30_000),
      },
    );
    // A new draft's tag may not exist until GitHub publishes the draft. The
    // commits API answers an unknown ref with 422 "No commit found for SHA";
    // any other 422 is a validation failure and stays an error.
    if (!required) {
      if (response.status === 404) return;
      if (response.status === 422) {
        const body = (await response
          .clone()
          .json()
          .catch(() => null)) as { message?: unknown } | null;
        if (typeof body?.message === "string" && body.message.startsWith("No commit found for SHA"))
          return;
      }
    }
    if (!response.ok)
      throw new Error(
        `GET https://api.github.com/repos/${FORK_RELEASE_REPOSITORY}/commits/${plan.tag} failed (HTTP ${response.status}).`,
      );
    if (((await response.json()) as { sha?: string }).sha !== plan.sha)
      throw new Error("Release tag does not resolve to the pinned source commit.");
  };
  type Release = {
    id: number;
    tag_name: string;
    draft: boolean;
    target_commitish: string;
    assets: { name: string; digest?: string; size: number }[];
  };
  // One compact JSON line per release, so output scales with what is read, not
  // with GitHub's full release objects (uploader records on every asset).
  const RELEASE_JQ =
    "{id, tag_name, draft, target_commitish, assets: [.assets[] | {name, digest, size}]} | tojson";
  const jsonLines = <T>(output: string) =>
    output
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as T);
  let releaseId: number | undefined;
  const findRelease = () => {
    // The tags endpoint never returns drafts, so a draft is found by scanning the list.
    const found =
      releaseId === undefined
        ? jsonLines<Release>(
            gh(
              "api",
              "--paginate",
              `repos/${FORK_RELEASE_REPOSITORY}/releases?per_page=100`,
              "--jq",
              `.[] | select(.tag_name == ${JSON.stringify(plan.tag)}) | ${RELEASE_JQ}`,
            ),
          )[0]
        : jsonLines<Release>(
            gh("api", `repos/${FORK_RELEASE_REPOSITORY}/releases/${releaseId}`, "--jq", RELEASE_JQ),
          )[0];
    if (found && found.tag_name !== plan.tag) throw new Error("GitHub release tag mismatch.");
    if (found) releaseId = found.id;
    return found;
  };
  // The release list lags drafts created moments ago, so look a few times
  // before concluding that this tag has no release yet.
  const settleRelease = async () => {
    for (let attempt = 1; ; attempt++) {
      const found = findRelease();
      if (found || attempt >= RELEASE_LIST_POLLS) return found;
      await Effect.runPromise(Effect.sleep(Duration.millis(RELEASE_LIST_POLL_MS)));
    }
  };
  const getRelease = () => {
    const found = findRelease();
    if (!found) throw new Error("Expected fork release is missing, including drafts.");
    return found;
  };
  let release: Release;
  const verifyAssets = (expected: string[]) => {
    release = getRelease();
    if (release.target_commitish !== plan.sha)
      throw new Error("GitHub release source revision mismatch.");
    for (const name of expected) {
      const asset = release.assets.find((asset) => asset.name === name);
      if (
        !asset ||
        asset.size !== FS.statSync(Path.join(assets, name)).size ||
        asset.digest !== `sha256:${digest(Path.join(assets, name))}`
      )
        throw new Error("Required GitHub asset is missing or has a different digest.");
    }
  };
  const upload = (files: string[]) => {
    release = getRelease();
    for (const name of files) {
      const present = release.assets.find((asset) => asset.name === name);
      if (present) {
        verifyAssets([name]);
        continue;
      }
      if (!release.draft)
        throw new Error("Refusing to repair an incomplete public release automatically.");
      gh(
        "api",
        "-X",
        "POST",
        `https://uploads.github.com/repos/${FORK_RELEASE_REPOSITORY}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
        "-H",
        "Content-Type: application/octet-stream",
        "--input",
        Path.join(assets, name),
      );
    }
  };
  const settleAll = async <T>(
    items: ReadonlyArray<T>,
    operation: (item: T) => Promise<void>,
    failure: string,
  ) => {
    const results = await Promise.allSettled(items.map(operation));
    const reasons = results.flatMap((result) =>
      result.status === "rejected"
        ? [result.reason instanceof Error ? result.reason.message : "Unknown failure."]
        : [],
    );
    if (reasons.length) throw new Error(`${failure} ${reasons.join(" ")}`);
  };
  const uploadPackage = async (pkg: (typeof packages)[number]) => {
    // A transient answer must never read as "absent" here.
    if (await npmPublished(pkg.manifest.name, plan.version, pkg.integrity)) return;
    try {
      await runAsync("npm", [
        "publish",
        pkg.file,
        "--access",
        "public",
        "--provenance",
        "--tag",
        plan.stagingTag,
      ]);
    } catch (error) {
      // A version still in review reads as absent, so a re-run publishes it again
      // and npm refuses. The visibility check still verifies its bytes.
      if (
        !(error instanceof CommandError) ||
        !/EPUBLISHCONFLICT|cannot publish over the previously published version/i.test(error.stderr)
      )
        throw error;
      console.log(
        `npm already has ${pkg.manifest.name}@${plan.version}, presumably still in review; checking it instead.`,
      );
    }
  };
  const npm = await publishForkReleaseSequence({
    ensureDraft: async () => {
      await verifyTag(false);
      let existing = await settleRelease();
      if (!existing) {
        // Keep the id the API returns and read the release by id from here on.
        let created: Release | undefined;
        try {
          created = JSON.parse(
            gh(
              "api",
              "-X",
              "POST",
              `repos/${FORK_RELEASE_REPOSITORY}/releases`,
              "--jq",
              RELEASE_JQ,
              "-f",
              `tag_name=${plan.tag}`,
              "-f",
              `target_commitish=${plan.sha}`,
              "-F",
              "draft=true",
              "-F",
              `prerelease=${plan.channel !== "stable"}`,
              "-f",
              `name=${forkReleaseTitle(plan)}`,
              "-f",
              `body=${forkReleaseBody(plan)}`,
            ),
          ) as Release;
        } catch (error) {
          // A draft this list had not caught up with yet: reuse it, never add a second.
          existing = await settleRelease();
          if (!existing) throw error;
        }
        if (created) {
          if (created.tag_name !== plan.tag || typeof created.id !== "number")
            throw new Error("GitHub did not return the created release.");
          releaseId = created.id;
        }
      }
      release = existing ?? getRelease();
      if (release.target_commitish !== plan.sha)
        throw new Error("Existing release belongs to another source revision.");
    },
    uploadBinaries: async () => upload(names.filter((name) => !plan.feedAssets.includes(name))),
    verifyBinaries: async () =>
      verifyAssets(names.filter((name) => !plan.feedAssets.includes(name))),
    uploadFeeds: async () => upload(plan.feedAssets),
    verifyCompleteRelease: async () => verifyAssets(names),
    publishRelease: async () => {
      if (getRelease().draft)
        gh(
          "api",
          "-X",
          "PATCH",
          `repos/${FORK_RELEASE_REPOSITORY}/releases/${releaseId}`,
          "-F",
          "draft=false",
          "-f",
          `make_latest=${plan.channel === "stable"}`,
        );
      await verifyTag(true);
      if (getRelease().draft) throw new Error("GitHub release publication is not yet verifiable.");
    },
    publishIndex: async () => {
      if (plan.channel === "preview") return;
      const releases: Parameters<typeof forkReleaseIndex>[0][number][] = jsonLines(
        gh(
          "api",
          "--paginate",
          `repos/${FORK_RELEASE_REPOSITORY}/releases?per_page=100`,
          "--jq",
          ".[] | {tag_name, draft, assets: [.assets[] | {name}]} | tojson",
        ),
      );
      // The list can still lag this release; read it by id rather than drop it.
      if (!releases.some((entry) => entry.tag_name === plan.tag)) releases.push(getRelease());
      const index = forkReleaseIndex(releases);
      // A release without a macOS or Windows feed, or without Windows at all, is
      // deliberately incomplete, so the index keeps the previous entries instead.
      if (
        plan.signing.mac &&
        plan.signing.win &&
        plan.windows &&
        !index.some((entry) => entry.tag_name === plan.tag)
      )
        throw new Error("New complete release is missing from the release index.");
      writeJson("prepared/index.json", index);
      const get = (path: string) =>
        releaseFetch(`https://api.github.com/repos/${FORK_RELEASE_REPOSITORY}/${path}`, {
          headers: {
            Authorization: `Bearer ${process.env.GH_TOKEN}`,
            Accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(30_000),
        });
      const branch = await get(`git/ref/heads/${FORK_RELEASE_INDEX_BRANCH}`);
      if (branch.status === 404)
        gh(
          "api",
          "-X",
          "POST",
          `repos/${FORK_RELEASE_REPOSITORY}/git/refs`,
          "-f",
          `ref=refs/heads/${FORK_RELEASE_INDEX_BRANCH}`,
          "-f",
          `sha=${plan.sha}`,
        );
      else if (!branch.ok)
        throw new Error(
          `GET https://api.github.com/repos/${FORK_RELEASE_REPOSITORY}/git/ref/heads/${FORK_RELEASE_INDEX_BRANCH} failed (HTTP ${branch.status}).`,
        );
      // GitHub Contents creates a commit and atomically advances the branch ref.
      // A failed write/CAS leaves the old file and its public raw URL untouched.
      await publishAtomicReleaseIndex(FS.readFileSync("prepared/index.json", "utf8"), {
        read: async () => {
          const response = await get(`contents/index.json?ref=${FORK_RELEASE_INDEX_BRANCH}`);
          if (response.status === 404) return null;
          if (!response.ok)
            throw new Error(
              `GET https://api.github.com/repos/${FORK_RELEASE_REPOSITORY}/contents/index.json failed (HTTP ${response.status}).`,
            );
          const file = (await response.json()) as {
            sha: string;
            encoding: string;
            content: string;
          };
          if (
            file.encoding !== "base64" ||
            typeof file.sha !== "string" ||
            typeof file.content !== "string"
          )
            throw new Error("Invalid release index storage response.");
          return { sha: file.sha, content: Buffer.from(file.content, "base64").toString("utf8") };
        },
        write: async (content, sha) => {
          writeJson("prepared/index-publication.json", {
            message: `chore(release): index ${plan.tag}`,
            branch: FORK_RELEASE_INDEX_BRANCH,
            content: Buffer.from(content).toString("base64"),
            ...(sha ? { sha } : {}),
          });
          gh(
            "api",
            "-X",
            "PUT",
            `repos/${FORK_RELEASE_REPOSITORY}/contents/index.json`,
            "--input",
            "prepared/index-publication.json",
          );
        },
      });
    },
    // The release is public by now, so the launcher can always download its archive.
    // It publishes under a staging tag that installs nothing until promotion.
    publishNpm: async () => {
      if (plan.npm)
        await settleAll(packages, uploadPackage, "The fork launcher failed publication.");
    },
    checkNpm: async () =>
      combineChecks(
        await Promise.all(
          packages.map((pkg) => npmVisible(pkg.manifest.name, plan.version, pkg.integrity)),
        ),
      ),
    promoteNpmTags: async () =>
      settleAll(
        packages,
        (pkg) => promoteTags(pkg.manifest.name, plan),
        "Fork launcher dist-tag promotion failed.",
      ),
  });
  reportNpm(plan.npm ? npm : "skipped", plan);
}

/** Require all release manifests to share one base version while keeping workspace `t3` private. */
export function readForkReleaseBaseVersion(rootDir = ".") {
  const manifests = releasePackageFiles.map((file) => ({
    file,
    manifest: JSON.parse(FS.readFileSync(Path.join(rootDir, file), "utf8")) as {
      version?: unknown;
      private?: unknown;
    },
  }));
  const serverManifest = manifests.find(
    ({ file }) => file === "apps/server/package.json",
  )?.manifest;
  if (serverManifest?.private !== true) throw new Error("Workspace t3 must remain private.");
  const versions = new Set(
    manifests.map(({ file, manifest }) => {
      if (typeof manifest.version !== "string" || !manifest.version.trim())
        throw new Error(`Missing version in ${file}.`);
      return manifest.version;
    }),
  );
  if (versions.size !== 1)
    throw new Error(
      `Release package manifests disagree on version: ${manifests.map(({ file, manifest }) => `${file}=${String(manifest.version)}`).join(", ")}.`,
    );
  return [...versions][0]!;
}

async function main() {
  const mode = process.argv[2];
  if (mode === "preflight") {
    assertCi();
    // The workflow states the channel for every event; nothing is inferred
    // from the trigger.
    const channel = process.env.RELEASE_CHANNEL || "preview";
    const signing = releaseSigningPolicy(
      channel,
      process.env.ALLOW_UNSIGNED === "true",
      process.env,
    );
    const connect = resolveForkConnectReleaseConfig(process.env);
    const npm = forkNpmPublishingReady(process.env);
    if (!npm)
      console.log(
        "npm publication skipped: FORK_NPM_TRUSTED_PUBLISHING_READY is not true. Only the GitHub release will publish.",
      );
    const sha = run("git", ["rev-parse", "HEAD"]);
    const manifestVersion = readForkReleaseBaseVersion();
    const timestamp = process.env.RELEASE_DATE;
    if (!timestamp || Number.isNaN(Date.parse(timestamp)))
      throw new Error("Release run creation date is required for retry-stable versions.");
    const date = new Date(timestamp).toISOString().slice(0, 10).replaceAll("-", "");
    const runNumber = process.env.GITHUB_RUN_NUMBER ?? "";
    if (!/^\d+$/.test(runNumber)) throw new Error("Release run number is required.");
    const version = resolveForkReleaseVersion({
      channel,
      manifestVersion,
      date,
      runNumber,
      releaseVersion: process.env.RELEASE_VERSION,
      eventName: process.env.GITHUB_EVENT_NAME,
      refName: process.env.GITHUB_REF_NAME,
    });
    const plan = forkReleasePlan({
      repository: process.env.GITHUB_REPOSITORY!,
      sha,
      version,
      channel,
      signing,
      npm,
      windows: true,
    });
    writeJson("release-plan.json", plan);
    // The build jobs run outside this environment, so they get the team id
    // resolved here instead of looking it up in a narrower variable scope.
    const team = process.env.APPLE_TEAM_ID?.trim() ?? "";
    FS.appendFileSync(
      process.env.GITHUB_OUTPUT!,
      [
        `ref=${sha}`,
        `version=${version}`,
        `release_channel=${channel}`,
        `mac_signed=${signing.mac}`,
        `win_signed=${signing.win}`,
        `apple_team_id=${/^[A-Za-z0-9]+$/.test(team) ? team : ""}`,
        `relay_url=${connect.relayUrl}`,
        `cloud_mint_public_key=${connect.cloudMintPublicKey}`,
        `clerk_publishable_key=${connect.clerkPublishableKey}`,
        `clerk_jwt_template=${connect.clerkJwtTemplate}`,
        `clerk_cli_oauth_client_id=${connect.clerkCliOAuthClientId}`,
        `hosted_app_url=${connect.hostedAppUrl}`,
        `matrix=${JSON.stringify({ include: FORK_DESKTOP_MATRIX })}`,
      ].join("\n") + "\n",
    );
  } else if (mode === "signing") {
    // Preflight resolved signing once, inside the release environment. A build
    // job only confirms that the credentials its planned-signed platform needs
    // reached this runner, and fails closed when they did not.
    const planned = {
      mac: process.env.MAC_SIGNED === "true",
      win: process.env.WIN_SIGNED === "true",
    };
    const platform = process.env.BUILD_PLATFORM;
    const required =
      platform === "mac"
        ? MAC_RELEASE_CREDENTIALS
        : platform === "win"
          ? windowsSigningCredentials(process.env)
          : [];
    const missing = required.filter((key) => !process.env[key]?.trim());
    if (
      (platform === "mac" ? planned.mac : platform === "win" ? planned.win : false) &&
      missing.length
    )
      throw new Error(
        `The release plans a signed ${platform} build, but this job cannot see ${missing
          .map((key) =>
            RELEASE_CREDENTIAL_VARIABLES.includes(key) ? `${key} (variable)` : `${key} (secret)`,
          )
          .join(
            ", ",
          )}. The signing job must have the same configuration and protected environment as preflight.`,
      );
    FS.appendFileSync(
      process.env.GITHUB_OUTPUT!,
      `mac_signed=${planned.mac}\nwin_signed=${planned.win}\n`,
    );
  } else if (mode === "publish") {
    // The publish job checks for the Windows installer; its build may fail without blocking.
    const windows = process.env.WINDOWS_BUILT;
    if (windows !== "true" && windows !== "false")
      throw new Error("WINDOWS_BUILT must say whether the Windows x64 build is in this release.");
    const plan = forkReleasePlan({ ...readPlan(), windows: windows === "true" });
    if (!plan.windows)
      console.log(
        "The Windows x64 build failed: this release leaves out the Windows assets, and the npm launcher has no Windows build.",
      );
    await publishPrepared(plan);
  } else if (mode === "promote") {
    await promotePublished(process.env.PROMOTE_VERSION ?? "");
  } else throw new Error("Use preflight, signing, publish --execute or promote --execute.");
}
if (process.argv[1] && import.meta.url === URL.pathToFileURL(Path.resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error(
      error instanceof Error && !(error instanceof SyntaxError)
        ? error.message
        : "Fork release operation failed; verify credentials, trusted-publisher allowed actions and the immutable prepared artifacts. Nothing should be inferred from a dry run.",
    );
    process.exitCode = 1;
  });
