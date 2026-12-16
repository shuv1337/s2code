// oxlint-disable-next-line effecttsgo/node-builtin-import -- Validates Ed25519 SPKI PEM in release preflight.
import * as NodeCrypto from "node:crypto";
import {
  CLI_ARCHIVE_PLATFORM_KEYS,
  cliArchiveFileName,
  cliArchiveFileNames,
} from "@t3tools/shared/cliRelease";
import { resolveChannelIdentity } from "@t3tools/shared/channelIdentity";
import { forkClerkPublishableKey, forkHostedOrigin } from "@t3tools/shared/hostedConfig";
import { NPM_PACKAGE_NAME, PRODUCT_RELEASE_REPOSITORY } from "@t3tools/shared/productIdentity";

export const FORK_RELEASE_REPOSITORY = PRODUCT_RELEASE_REPOSITORY;
export const FORK_RELEASE_WORKFLOW = "release.yml";
export const FORK_RELEASE_INDEX_BRANCH = "fork-release-index";
export const FORK_RELEASE_INDEX_URL = `https://raw.githubusercontent.com/${FORK_RELEASE_REPOSITORY}/${FORK_RELEASE_INDEX_BRANCH}/index.json`;

/** The backing store must publish with compare-and-swap, never delete before write. */
export async function publishAtomicReleaseIndex(
  content: string,
  store: {
    read: () => Promise<{ sha: string; content: string } | null>;
    write: (content: string, previousSha: string | undefined) => Promise<void>;
  },
) {
  const previous = await store.read();
  if (previous?.content === content) return;
  await store.write(content, previous?.sha);
  if ((await store.read())?.content !== content)
    throw new Error("Published release index content mismatch.");
}

/** `runs-on` for the self-hosted macOS arm64 job, as the JSON string workflow_call inputs require. */
export const FORK_MACOS_ARM64_SELF_HOSTED_RUNNER = JSON.stringify([
  "self-hosted",
  "macOS",
  "ARM64",
  "shuvbot-macos",
]);
/** The single launcher; the retired @s2code/t3-* and @s2code/cli names are never published again. */
export const FORK_NPM_PACKAGES = [NPM_PACKAGE_NAME];
export const forkNpmPublishingReady = (env: Readonly<Record<string, string | undefined>>) =>
  env.FORK_NPM_TRUSTED_PUBLISHING_READY === "true";
export const FORK_DESKTOP_MATRIX = [
  {
    label: "macOS arm64",
    platform: "mac",
    arch: "arm64",
    runner: FORK_MACOS_ARM64_SELF_HOSTED_RUNNER,
    target: "dmg",
    rust_target: "aarch64-apple-darwin",
    resource_key: "darwin-arm64",
    cli_archive: true,
  },
  {
    label: "Linux x64",
    platform: "linux",
    arch: "x64",
    runner: "ubuntu-24.04",
    target: "AppImage",
    rust_target: "x86_64-unknown-linux-gnu",
    resource_key: "linux-x64",
    cli_archive: true,
  },
  {
    label: "Linux arm64",
    platform: "linux",
    arch: "arm64",
    runner: "ubuntu-24.04-arm",
    target: "AppImage",
    rust_target: "aarch64-unknown-linux-gnu",
    resource_key: "linux-arm64",
    cli_archive: true,
  },
  {
    label: "Windows x64",
    platform: "win",
    arch: "x64",
    runner: "windows-2025",
    target: "nsis",
    rust_target: "x86_64-pc-windows-msvc",
    resource_key: "win32-x64",
    cli_archive: true,
  },
] as const;
export const MAC_RELEASE_CREDENTIALS = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_TEAM_ID",
];
/** Signing inputs that are configuration rather than secrets, so they come from `vars`. */
export const RELEASE_CREDENTIAL_VARIABLES = ["APPLE_TEAM_ID"];
export const FORK_CONNECT_REQUIRED_VARIABLES = [
  "T3CODE_RELAY_URL",
  "T3CODE_CLOUD_MINT_PUBLIC_KEY",
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
] as const;

export interface ForkConnectReleaseConfig {
  readonly enabled: boolean;
  readonly relayUrl: string;
  readonly cloudMintPublicKey: string;
  readonly clerkPublishableKey: string;
  readonly clerkJwtTemplate: string;
  readonly clerkCliOAuthClientId: string;
  readonly hostedAppUrl: string;
}

/** Validate public Connect release variables all-or-nothing so nightlies stay cloudless until complete. */
export function resolveForkConnectReleaseConfig(env: Environment): ForkConnectReleaseConfig {
  const rawRelayUrl = env.T3CODE_RELAY_URL?.trim() ?? "";
  const cloudMintPublicKey = (env.T3CODE_CLOUD_MINT_PUBLIC_KEY?.trim() ?? "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\n", "\\n");
  const rawClerkPublishableKey = env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() ?? "";
  const clerkJwtTemplate = env.T3CODE_CLERK_JWT_TEMPLATE?.trim() ?? "";
  const clerkCliOAuthClientId = env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() ?? "";
  const rawHostedAppUrl = env.T3CODE_HOSTED_APP_URL?.trim() ?? "";

  const values: Record<(typeof FORK_CONNECT_REQUIRED_VARIABLES)[number], string> = {
    T3CODE_RELAY_URL: rawRelayUrl,
    T3CODE_CLOUD_MINT_PUBLIC_KEY: cloudMintPublicKey,
    T3CODE_CLERK_PUBLISHABLE_KEY: rawClerkPublishableKey,
    T3CODE_CLERK_JWT_TEMPLATE: clerkJwtTemplate,
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: clerkCliOAuthClientId,
  };
  const anySet =
    Object.values(values).some((value) => value.length > 0) || rawHostedAppUrl.length > 0;
  if (!anySet) {
    return {
      enabled: false,
      relayUrl: "",
      cloudMintPublicKey: "",
      clerkPublishableKey: "",
      clerkJwtTemplate: "",
      clerkCliOAuthClientId: "",
      hostedAppUrl: "",
    };
  }
  const missing = FORK_CONNECT_REQUIRED_VARIABLES.filter((key) => values[key].length === 0);
  if (missing.length > 0) {
    throw new Error(
      `Incomplete Connect public configuration: missing ${missing.join(", ")}. Set all five required repository variables (${FORK_CONNECT_REQUIRED_VARIABLES.join(", ")}) or leave all unset for a cloudless build.`,
    );
  }
  const relayUrl = forkHostedOrigin(rawRelayUrl);
  if (relayUrl === null) {
    throw new Error("T3CODE_RELAY_URL must be a fork-owned HTTPS origin.");
  }
  const pem = cloudMintPublicKey.replace(/\\n/gu, "\n");
  if (/PRIVATE KEY/iu.test(pem) || !/^-----BEGIN PUBLIC KEY-----\n/u.test(pem)) {
    throw new Error("T3CODE_CLOUD_MINT_PUBLIC_KEY must be an Ed25519 SPKI public key PEM.");
  }
  try {
    const key = NodeCrypto.createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("wrong key type");
    }
  } catch {
    throw new Error("T3CODE_CLOUD_MINT_PUBLIC_KEY must be a valid Ed25519 SPKI public key PEM.");
  }
  const clerkPublishableKey = forkClerkPublishableKey(rawClerkPublishableKey);
  if (clerkPublishableKey === null) {
    throw new Error("T3CODE_CLERK_PUBLISHABLE_KEY must be a valid fork-owned Clerk key.");
  }
  if (/[\r\n]/u.test(clerkJwtTemplate)) {
    throw new Error("T3CODE_CLERK_JWT_TEMPLATE must be a single-line value.");
  }
  if (/[\r\n]/u.test(clerkCliOAuthClientId)) {
    throw new Error("T3CODE_CLERK_CLI_OAUTH_CLIENT_ID must be a single-line value.");
  }
  let hostedAppUrl = "";
  if (rawHostedAppUrl.length > 0) {
    const validatedHostedAppUrl = forkHostedOrigin(rawHostedAppUrl);
    if (validatedHostedAppUrl === null) {
      throw new Error("T3CODE_HOSTED_APP_URL must be a fork-owned HTTPS origin.");
    }
    hostedAppUrl = validatedHostedAppUrl;
  }
  return {
    enabled: true,
    relayUrl,
    cloudMintPublicKey,
    clerkPublishableKey,
    clerkJwtTemplate,
    clerkCliOAuthClientId,
    hostedAppUrl,
  };
}
export const WIN_RELEASE_CREDENTIALS = [
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_TRUSTED_SIGNING_ENDPOINT",
  "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
  "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
  "AZURE_TRUSTED_SIGNING_PUBLISHER_NAME",
];
type Environment = Readonly<Record<string, string | undefined>>;
/** OIDC uses the Azure CLI session established in the protected release job. */
export function windowsSigningCredentials(env: Environment): ReadonlyArray<string> {
  return env.AZURE_SIGNING_AUTH === "oidc"
    ? [
        ...WIN_RELEASE_CREDENTIALS.filter((key) => key !== "AZURE_CLIENT_SECRET"),
        "AZURE_SUBSCRIPTION_ID",
      ]
    : WIN_RELEASE_CREDENTIALS;
}

export function releaseSigningPolicy(channel: string, allowUnsigned: boolean, env: Environment) {
  if (!["stable", "nightly", "preview"].includes(channel))
    throw new Error("Unsupported fork release channel.");
  if (channel === "stable" && allowUnsigned)
    throw new Error("Stable releases cannot opt into unsigned publication.");
  const missingMac = MAC_RELEASE_CREDENTIALS.filter((key) => !env[key]?.trim());
  const missingWin = windowsSigningCredentials(env).filter((key) => !env[key]?.trim());
  if ((!allowUnsigned || channel === "stable") && (missingMac.length || missingWin.length))
    throw new Error(
      `Missing fork signing configuration: ${[...missingMac, ...missingWin].join(", ")}. Only nightly/preview can explicitly allow_unsigned.`,
    );
  return {
    mac: missingMac.length === 0,
    win: missingWin.length === 0,
    unsigned: missingMac.length > 0 || missingWin.length > 0,
  };
}
/**
 * Match upstream's `patch + 1` prerelease track (`0.1.14` -> `0.1.15-nightly.*`) so fork
 * nightlies sort after the checked-in stable base and stay aligned with upstream nightly lines.
 */
export function resolveForkPrereleaseBaseVersion(manifestVersion: string): string {
  const stableCore = manifestVersion.replace(/[-+].*$/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(stableCore);
  if (!match) {
    throw new Error(`Invalid release base version: ${manifestVersion}.`);
  }
  const [, major, minor, patch] = match;
  return `${major}.${minor}.${Number(patch) + 1}`;
}
export function resolveForkReleaseVersion(input: {
  readonly channel: string;
  readonly manifestVersion: string;
  readonly date: string;
  readonly runNumber: string;
  readonly releaseVersion?: string | undefined;
  readonly eventName?: string | undefined;
  readonly refName?: string | undefined;
}): string {
  if (!["stable", "nightly", "preview"].includes(input.channel))
    throw new Error("Unsupported fork release channel.");
  const stableCore = input.manifestVersion.replace(/[-+].*$/, "");
  if (!/^(\d+)\.(\d+)\.(\d+)$/.test(stableCore))
    throw new Error(`Invalid release base version: ${input.manifestVersion}.`);
  const override = input.releaseVersion?.trim();
  if (input.channel === "stable") {
    return (
      (input.eventName === "push" ? input.refName : override || stableCore)?.replace(/^v/, "") ?? ""
    );
  }
  if (override) return override;
  if (!/^\d{8}$/.test(input.date))
    throw new Error("Release run creation date is required for retry-stable versions.");
  if (!/^\d+$/.test(input.runNumber)) throw new Error("Release run number is required.");
  return `${resolveForkPrereleaseBaseVersion(input.manifestVersion)}-${input.channel}.${input.date}.${input.runNumber}`;
}
/**
 * The npm dist-tags a channel publishes, primary tag first. The fork ships only
 * nightly, so a nightly also moves `latest`, which a bare `npx shuv2code` installs.
 */
export function forkDistTags(channel: string) {
  return channel === "stable"
    ? ["latest"]
    : channel === "nightly"
      ? ["nightly", "latest"]
      : [channel];
}
export function forkReleasePlan(input: {
  repository: string;
  sha: string;
  version: string;
  channel: string;
  signing: ReturnType<typeof releaseSigningPolicy>;
  /** Whether this release also publishes the npm packages; GitHub assets always publish. */
  npm: boolean;
  /**
   * Whether the Windows x64 build is in this release. Its build may fail without
   * blocking the others; the release then leaves out the Windows assets, and the
   * launcher it publishes pins no Windows checksum.
   */
  windows: boolean;
}) {
  if (typeof input.npm !== "boolean") throw new Error("Invalid release npm policy.");
  if (typeof input.windows !== "boolean") throw new Error("Invalid release Windows policy.");
  if (input.repository !== FORK_RELEASE_REPOSITORY)
    throw new Error("Release publication is restricted to the fork repository.");
  if (!/^[a-f0-9]{40}$/i.test(input.sha))
    throw new Error("One exact release source commit is required.");
  if (
    [input.signing.mac, input.signing.win, input.signing.unsigned].some(
      (value) => typeof value !== "boolean",
    ) ||
    input.signing.unsigned !== (!input.signing.mac || !input.signing.win)
  )
    throw new Error("Invalid release signing policy.");
  if (
    !/^\d+\.\d+\.\d+(?:-(?:nightly|preview)\.\d{8}\.\d+)?$/.test(input.version) ||
    resolveChannelIdentity(input.version).channel !== input.channel
  )
    throw new Error("Release version does not match its installation channel.");
  if (input.channel === "stable" && input.signing.unsigned)
    throw new Error("Unsigned stable publication is prohibited.");
  // Electron's macOS and Windows updaters require a signature, so an unsigned
  // platform gets no feed and is reached only by a deliberate download. Linux
  // updates are checksum-only, so their feeds always publish.
  const prefix = input.channel === "stable" ? "latest" : "nightly";
  const cliKeys = forkCliPlatformKeys(input.windows);
  return {
    repository: input.repository,
    sha: input.sha,
    version: input.version,
    channel: input.channel,
    signing: input.signing,
    npm: input.npm,
    windows: input.windows,
    tag: `v${input.version}`,
    distTag: forkDistTags(input.channel)[0]!,
    distTags: forkDistTags(input.channel),
    stagingTag: `release-${input.sha.slice(0, 12)}-${input.version}`,
    title: `${input.signing.unsigned ? "UNSIGNED — " : ""}S2Code ${input.channel === "nightly" ? "Nightly" : input.channel} v${input.version}`,
    cliAssets: cliKeys.map((key) => cliArchiveFileName(input.version, key)),
    feedAssets:
      input.channel === "preview"
        ? []
        : [
            ...(input.signing.mac ? [`${prefix}-mac.yml`] : []),
            `${prefix}-linux.yml`,
            `${prefix}-linux-arm64.yml`,
            ...(input.signing.win && input.windows ? [`${prefix}.yml`] : []),
          ],
  };
}
export type ForkReleasePlan = ReturnType<typeof forkReleasePlan>;

export function forkCliPlatformKeys(windows: boolean) {
  return CLI_ARCHIVE_PLATFORM_KEYS.filter((key) => windows || !key.startsWith("win32-"));
}

// Keep display text separate from the plan serialized into release.json.
export function forkReleaseTitle(plan: Pick<ForkReleasePlan, "title">) {
  return plan.title.replace(/^UNSIGNED — /, "");
}

export function forkReleaseBody(
  plan: Pick<ForkReleasePlan, "signing" | "sha" | "windows" | "npm">,
) {
  return [
    "Local/direct desktop and CLI release.",
    "### macOS",
    plan.signing.mac
      ? "The macOS desktop apps are signed and notarized, with stapled tickets verified in the update ZIPs. The DMG containers themselves are not signed."
      : "WARNING: The macOS desktop apps are unsigned and not notarized. They ship no updater feed and are never offered as automatic updates; install them deliberately.",
    "### Windows",
    !plan.windows
      ? "The Windows x64 build failed, so this release has no Windows installer or Windows CLI archive, and its npm launcher has no Windows build: `npx shuv2code` is unavailable on Windows for this version."
      : plan.signing.win
        ? "The Windows installers are signed."
        : "The Windows installers are unsigned. They ship no updater feed and are never offered as automatic updates; install them deliberately.",
    ...(plan.npm
      ? [
          "### npm",
          "`npm i -g shuv2code` installs a small launcher. On first run it downloads this release's CLI archive and refuses it unless its SHA-256 matches the checksum published inside the npm package. `@s2code/cli` and `@s2code/t3-<platform>` are retired: replace an `@s2code/cli` install with `npm uninstall -g @s2code/cli && npm i -g shuv2code`.",
        ]
      : []),
    `Source: ${plan.sha}.`,
  ].join("\n\n");
}

export function desktopAssetGroups(version: string, windows = true) {
  return FORK_DESKTOP_MATRIX.filter((target) => windows || target.platform !== "win").flatMap(
    (target) => {
      const extensions =
        target.platform === "mac"
          ? ["dmg", "zip"]
          : target.platform === "linux"
            ? ["AppImage", "deb"]
            : ["exe"];
      return extensions.map((extension) => {
        const aliases =
          target.platform === "linux" && target.arch === "x64"
            ? extension === "deb"
              ? ["amd64", "x64"]
              : ["x86_64", "x64"]
            : [target.arch];
        return aliases.map((arch) => `S2Code-${version}-${arch}.${extension}`);
      });
    },
  );
}
/** Optional: release.yml's nitro_android job may fail or skip without holding up the nightly. */
export const nitroAndroidApkFileName = (version: string) => `s2code-nitro-android-${version}.apk`;
export function requiredDesktopAssets(
  version: string,
  names: ReadonlyArray<string>,
  windows = true,
) {
  return desktopAssetGroups(version, windows).map((group) => {
    const found = group.filter((name) => names.includes(name));
    if (found.length !== 1)
      throw new Error(`Expected exactly one desktop asset: ${group.join(" or ")}.`);
    return found[0]!;
  });
}
export function assertForkNpmManifest(value: unknown, version: string) {
  const manifest = value as {
    name?: string;
    version?: string;
    private?: boolean;
    repository?: { url?: string };
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const repository = manifest.repository?.url
    ?.replace(/^git\+/, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/$/, "");
  if (
    !manifest.name ||
    !FORK_NPM_PACKAGES.includes(manifest.name) ||
    manifest.name === "t3" ||
    manifest.private === true ||
    manifest.version !== version ||
    repository !== `https://github.com/${FORK_RELEASE_REPOSITORY}`
  )
    throw new Error(
      "Refusing publication outside the exact fork package/version/repository allowlist.",
    );
  // The launcher downloads its executable; a dependency would bring back the platform packages.
  if (
    Object.keys(manifest.dependencies ?? {}).length > 0 ||
    Object.keys(manifest.optionalDependencies ?? {}).length > 0
  )
    throw new Error("The launcher must have no dependencies.");
  return manifest as { name: string; version: string; repository: { url: string } };
}
export function assertForkNpmSet(manifests: ReadonlyArray<unknown>, version: string) {
  const checked = manifests.map((manifest) => assertForkNpmManifest(manifest, version));
  if (
    checked.length !== FORK_NPM_PACKAGES.length ||
    new Set(checked.map((manifest) => manifest.name)).size !== FORK_NPM_PACKAGES.length
  )
    throw new Error(`Exactly the ${FORK_NPM_PACKAGES.join(", ")} launcher is required.`);
  return checked;
}
export function assertForkDistTag(version: string, tag: string) {
  if (!/^\d+\.\d+\.\d+(?:-(?:nightly|preview)\.\d{8}\.\d+)?$/.test(version))
    throw new Error("Invalid fork release version.");
  const channel = resolveChannelIdentity(version).channel;
  if (
    !forkDistTags(channel).includes(tag) &&
    !new RegExp(`^release-[a-f0-9]{12}-${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(
      tag,
    )
  )
    throw new Error(
      "npm dist-tag must match the fork installation channel or its private release staging tag.",
    );
}
/** What a promote-only run moves: the channel dist-tags of one published version. */
export function forkPromotionPlan(version: string) {
  if (!/^\d+\.\d+\.\d+(?:-(?:nightly|preview)\.\d{8}\.\d+)?$/.test(version))
    throw new Error("Invalid fork release version.");
  const distTags = forkDistTags(resolveChannelIdentity(version).channel);
  return { version, tag: `v${version}`, distTag: distTags[0]!, distTags };
}
/**
 * The release feed consumes this tag_name/draft shape. Preview and incomplete/draft
 * releases never enter it, and neither does a release missing a platform feed,
 * which is how an unsigned macOS or Windows build stays out of automatic updates.
 */
export function forkReleaseIndex(
  releases: ReadonlyArray<{
    tag_name: string;
    draft?: boolean;
    assets?: ReadonlyArray<{ name: string }>;
  }>,
) {
  return releases
    .filter((release) => {
      const version = release.tag_name.replace(/^v/, "");
      if (release.draft || !/^\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?$/.test(version)) return false;
      const names = release.assets?.map((asset) => asset.name) ?? [];
      try {
        requiredDesktopAssets(version, names);
      } catch {
        return false;
      }
      if (
        !CLI_ARCHIVE_PLATFORM_KEYS.every((key) =>
          cliArchiveFileNames(version, key).some((name) => names.includes(name)),
        )
      )
        return false;
      const prefix = resolveChannelIdentity(version).channel === "stable" ? "latest" : "nightly";
      return [
        "SHA256SUMS",
        "release.json",
        `${prefix}-mac.yml`,
        `${prefix}-linux.yml`,
        `${prefix}-linux-arm64.yml`,
        `${prefix}.yml`,
      ].every((name) => names.includes(name));
    })
    .map((release) => ({ tag_name: release.tag_name, draft: false }));
}
/**
 * What a short look at npm found: the version, nothing yet (a 404, as while npm
 * reviews it), or only registry errors, with the last one.
 */
export type NpmCheck =
  | { status: "visible" }
  | { status: "pending" }
  | { status: "failed"; error: string };
/**
 * The launcher downloads its CLI archive from the GitHub release, so the release,
 * its feeds and the index go public before npm is touched. npm then never holds the
 * release back: a version still in npm's review leaves the dist-tags where they were.
 */
export async function publishForkReleaseSequence(operations: {
  ensureDraft: () => Promise<void>;
  uploadBinaries: () => Promise<void>;
  verifyBinaries: () => Promise<void>;
  uploadFeeds: () => Promise<void>;
  verifyCompleteRelease: () => Promise<void>;
  publishRelease: () => Promise<void>;
  publishIndex: () => Promise<void>;
  publishNpm: () => Promise<void>;
  checkNpm: () => Promise<NpmCheck>;
  promoteNpmTags: () => Promise<void>;
}): Promise<Exclude<NpmCheck, { status: "visible" }> | { status: "promoted" }> {
  await operations.ensureDraft();
  await operations.uploadBinaries();
  await operations.verifyBinaries();
  await operations.uploadFeeds();
  await operations.verifyCompleteRelease();
  await operations.publishRelease();
  await operations.publishIndex();
  await operations.publishNpm();
  const check = await operations.checkNpm();
  if (check.status !== "visible") return check;
  await operations.promoteNpmTags();
  return { status: "promoted" };
}
