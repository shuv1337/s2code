// oxlint-disable effecttsgo/node-builtin-import -- Reads checked-in release recipes as contract fixtures.
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  CLI_ARCHIVE_PLATFORM_KEYS,
  cliArchiveLegacyFileName,
  cliArchivePreviousFileName,
} from "@t3tools/shared/cliRelease";
import {
  FORK_DESKTOP_MATRIX,
  FORK_NPM_PACKAGES,
  MAC_RELEASE_CREDENTIALS,
  WIN_RELEASE_CREDENTIALS,
  releaseSigningPolicy,
  resolveForkConnectReleaseConfig,
  resolveForkPrereleaseBaseVersion,
  resolveForkReleaseVersion,
  forkReleasePlan,
  forkReleaseBody,
  forkReleaseTitle,
  assertForkNpmSet,
  assertForkNpmManifest,
  assertForkDistTag,
  forkReleaseIndex,
  publishForkReleaseSequence,
  type NpmCheck,
  desktopAssetGroups,
  publishAtomicReleaseIndex,
  FORK_RELEASE_INDEX_URL,
  forkNpmPublishingReady,
  FORK_MACOS_ARM64_SELF_HOSTED_RUNNER,
} from "./fork-release.ts";
import { releasePackageFiles } from "./tagged-source-version.ts";
import serverPackage from "../../apps/server/package.json" with { type: "json" };
const sha = "ab".repeat(20);
const fullCredentials = Object.fromEntries(
  [...MAC_RELEASE_CREDENTIALS, ...WIN_RELEASE_CREDENTIALS].map((key) => [key, "configured"]),
);
const plan = (channel = "stable", version = "1.2.3") =>
  forkReleasePlan({
    repository: "shuv1337/s2code",
    sha,
    version,
    channel,
    signing: releaseSigningPolicy(channel, false, fullCredentials),
    npm: true,
    windows: true,
  });
const manifests = (version = "1.2.3") =>
  FORK_NPM_PACKAGES.map((name) => ({
    name,
    version,
    repository: { url: "https://github.com/shuv1337/s2code" },
  }));
describe("fork release contract", () => {
  it("publishes npm only once the shuv2code trusted publisher is attested", () => {
    expect(forkNpmPublishingReady({ S2CODE_NPM_TRUSTED_PUBLISHING_READY: "true" })).toBe(false);
    expect(forkNpmPublishingReady({ FORK_NPM_TRUSTED_PUBLISHING_READY: "true" })).toBe(true);
  });
  it("keeps the last public index when atomic publication fails and uses a stable reader URL", async () => {
    const previous = { sha: "old-blob", content: '[{"tag_name":"v1.2.2","draft":false}]\n' };
    let current = previous;
    const next = '[{"tag_name":"v1.2.3","draft":false}]\n';
    let fail = true;
    const store = {
      read: async () => current,
      write: async (content: string, sha: string | undefined) => {
        expect(sha).toBe(current.sha);
        if (fail) throw new Error("injected upload failure");
        current = { sha: "new-blob", content };
      },
    };
    await expect(publishAtomicReleaseIndex(next, store)).rejects.toThrow("injected upload failure");
    expect(current).toEqual(previous);
    fail = false;
    await publishAtomicReleaseIndex(next, store);
    expect(current.content).toBe(next);
    expect(FORK_RELEASE_INDEX_URL).toBe(
      "https://raw.githubusercontent.com/shuv1337/s2code/fork-release-index/index.json",
    );
  });
  it("covers four native desktops and exactly four CLI architectures with matching Windows/Linux pairs", () => {
    expect(FORK_DESKTOP_MATRIX).toHaveLength(4);
    expect(FORK_DESKTOP_MATRIX.map((target) => target.runner)).toEqual([
      FORK_MACOS_ARM64_SELF_HOSTED_RUNNER,
      "ubuntu-24.04",
      "ubuntu-24.04-arm",
      "windows-2025",
    ]);
    expect(FORK_DESKTOP_MATRIX.filter((target) => target.cli_archive)).toHaveLength(4);
    expect(CLI_ARCHIVE_PLATFORM_KEYS).not.toContain("darwin-x64");
    for (const target of FORK_DESKTOP_MATRIX.filter((target) => target.platform === "win"))
      expect(
        FORK_DESKTOP_MATRIX.some(
          (linux) => linux.platform === "linux" && linux.arch === target.arch && linux.cli_archive,
        ),
      ).toBe(true);
  });
  it("fails closed without stable credentials, regardless of unsigned opt-in", () => {
    expect(() => releaseSigningPolicy("stable", false, {})).toThrow("Missing fork signing");
    expect(() => releaseSigningPolicy("stable", true, fullCredentials)).toThrow("Stable");
    expect(() => releaseSigningPolicy("nightly", false, {})).toThrow("allow_unsigned");
  });
  it("requires complete OIDC configuration without requiring a client secret", () => {
    const oidc = {
      ...fullCredentials,
      AZURE_SIGNING_AUTH: "oidc",
      AZURE_SUBSCRIPTION_ID: "subscription",
      AZURE_CLIENT_SECRET: "",
    };
    expect(releaseSigningPolicy("stable", false, oidc).win).toBe(true);
    expect(() =>
      releaseSigningPolicy("stable", false, { ...oidc, AZURE_SUBSCRIPTION_ID: "" }),
    ).toThrow("AZURE_SUBSCRIPTION_ID");
    expect(() =>
      releaseSigningPolicy("stable", false, { ...oidc, AZURE_SIGNING_AUTH: "" }),
    ).toThrow("AZURE_CLIENT_SECRET");
  });
  it("keeps unsigned disclosures in platform sections for nightly and preview builds", () => {
    for (const channel of ["nightly", "preview"]) {
      const version = `1.2.3-${channel}.20261014.1`;
      const value = forkReleasePlan({
        repository: "shuv1337/s2code",
        sha,
        version,
        channel,
        signing: releaseSigningPolicy(channel, true, {}),
        npm: false,
        windows: true,
      });
      expect(forkReleaseTitle(value)).not.toContain("UNSIGNED");
      if (channel === "nightly") {
        expect(forkReleaseTitle(value)).toBe(`S2Code Nightly v${version}`);
      }
      expect(forkReleaseBody(value)).toContain("WARNING: The macOS desktop apps are unsigned");
      expect(forkReleaseBody(value)).toContain("The Windows installers are unsigned.");
      expect(value.distTag).toBe(channel);
      // Unsigned macOS and Windows builds carry no updater feed; Linux
      // updates are checksum-only and keep theirs.
      expect(value.feedAssets).toEqual(
        channel === "preview" ? [] : ["nightly-linux.yml", "nightly-linux-arm64.yml"],
      );
    }
  });
  it.each([
    { mac: true, win: false },
    { mac: true, win: true },
    { mac: false, win: true },
    { mac: false, win: false },
  ])("describes macOS=$mac and Windows=$win independently", ({ mac, win }) => {
    const value = forkReleasePlan({
      repository: "shuv1337/s2code",
      sha,
      version: "1.2.3-nightly.20261014.1",
      channel: "nightly",
      signing: { mac, win, unsigned: !mac || !win },
      npm: false,
      windows: true,
    });
    expect(forkReleaseTitle(value)).toBe(`S2Code Nightly v${value.version}`);
    expect(value.title.startsWith("UNSIGNED — ")).toBe(!mac || !win);
    const body = forkReleaseBody(value);
    expect(body).not.toContain("### npm");
    expect(forkReleaseBody({ ...value, npm: true })).toContain(
      "### npm\n\n`npm i -g shuv2code` installs a small launcher.",
    );
    const macSection = body.split("### macOS\n\n")[1]!.split("### Windows")[0]!;
    const winSection = body.split("### Windows\n\n")[1]!;
    expect(macSection.includes("are signed and notarized")).toBe(mac);
    expect(macSection.includes("stapled tickets verified")).toBe(mac);
    expect(macSection.includes("WARNING:")).toBe(!mac);
    expect(macSection.includes("no updater feed")).toBe(!mac);
    expect(winSection.includes("are signed.")).toBe(win);
    expect(winSection.includes("are unsigned.")).toBe(!win);
    expect(winSection.includes("no updater feed")).toBe(!win);
    expect(body).toContain(`Source: ${sha}.`);
    expect(value.signing.unsigned).toBe(!mac || !win);
  });
  it("keeps a half-signed nightly out of the updater feed it cannot serve", () => {
    const value = (mac: boolean, win: boolean) =>
      forkReleasePlan({
        repository: "shuv1337/s2code",
        sha,
        version: "1.2.3-nightly.20261014.1",
        channel: "nightly",
        signing: { mac, win, unsigned: !mac || !win },
        npm: false,
        windows: true,
      }).feedAssets;
    expect(value(true, false)).not.toContain("nightly.yml");
    expect(value(true, false)).toContain("nightly-mac.yml");
    expect(value(false, true)).not.toContain("nightly-mac.yml");
    expect(value(false, true)).toContain("nightly.yml");
    expect(value(true, true)).toEqual([
      "nightly-mac.yml",
      "nightly-linux.yml",
      "nightly-linux-arm64.yml",
      "nightly.yml",
    ]);
  });
  it("leaves Windows out of a release whose Windows build failed, and says so", () => {
    const value = forkReleasePlan({
      ...plan("nightly", "1.2.3-nightly.20261014.1"),
      windows: false,
    });
    expect(value.feedAssets).toEqual([
      "nightly-mac.yml",
      "nightly-linux.yml",
      "nightly-linux-arm64.yml",
    ]);
    expect(value.cliAssets).toHaveLength(CLI_ARCHIVE_PLATFORM_KEYS.length - 1);
    expect(value.cliAssets.some((name) => name.includes("win32"))).toBe(false);
    expect(
      desktopAssetGroups(value.version, false)
        .flat()
        .some((name) => name.endsWith(".exe")),
    ).toBe(false);
    // npm still publishes the launcher, pinning only the archives that built.
    expect(value.npm).toBe(true);
    expect(forkReleaseBody(value).split("### Windows\n\n")[1]).toMatch(
      /^The Windows x64 build failed.*`npx shuv2code` is unavailable on Windows for this version\.\n/,
    );
  });
  it("keeps stable/nightly feeds channel-bound and rejects upstream repositories and channel/version mismatches", () => {
    const stable = plan();
    expect(stable.cliAssets).toEqual([
      "s2code-1.2.3-darwin-arm64.tar.gz",
      "s2code-1.2.3-linux-arm64.tar.gz",
      "s2code-1.2.3-linux-x64.tar.gz",
      "s2code-1.2.3-win32-x64.zip",
    ]);
    expect(stable).not.toHaveProperty("cliPreviousAssets");
    expect(stable).not.toHaveProperty("cliLegacyAssets");
    expect(stable.feedAssets).toEqual([
      "latest-mac.yml",
      "latest-linux.yml",
      "latest-linux-arm64.yml",
      "latest.yml",
    ]);
    expect(
      plan("nightly", "1.2.3-nightly.20261014.1").feedAssets.every((name) =>
        name.startsWith("nightly"),
      ),
    ).toBe(true);
    expect(() => forkReleasePlan({ ...plan(), repository: "pingdotgg/t3code" })).toThrow(
      "fork repository",
    );
    expect(() => plan("stable", "1.2.3-preview.20261014.1")).toThrow("channel");
  });
  it("derives patch + 1 prerelease versions while keeping overrides and stable resolution intact", () => {
    expect(resolveForkPrereleaseBaseVersion("0.1.14")).toBe("0.1.15");
    expect(resolveForkPrereleaseBaseVersion("0.1.14-nightly.20261201.1")).toBe("0.1.15");
    expect(resolveForkPrereleaseBaseVersion("0.1.14+build.7")).toBe("0.1.15");

    expect(
      resolveForkReleaseVersion({
        channel: "nightly",
        manifestVersion: "0.1.14",
        date: "20261207",
        runNumber: "42",
      }),
    ).toBe("0.1.15-nightly.20261207.42");
    expect(
      resolveForkReleaseVersion({
        channel: "preview",
        manifestVersion: "0.1.14",
        date: "20261207",
        runNumber: "42",
      }),
    ).toBe("0.1.15-preview.20261207.42");
    expect(
      resolveForkReleaseVersion({
        channel: "nightly",
        manifestVersion: "0.1.14-rc.1+abc",
        date: "20261207",
        runNumber: "42",
      }),
    ).toBe("0.1.15-nightly.20261207.42");
    expect(
      resolveForkReleaseVersion({
        channel: "nightly",
        manifestVersion: "0.1.14",
        date: "20261207",
        runNumber: "42",
        releaseVersion: "0.1.15-nightly.20261207.99",
      }),
    ).toBe("0.1.15-nightly.20261207.99");
    expect(
      resolveForkReleaseVersion({
        channel: "stable",
        manifestVersion: "0.1.14",
        date: "20261207",
        runNumber: "42",
      }),
    ).toBe("0.1.14");
    expect(
      resolveForkReleaseVersion({
        channel: "stable",
        manifestVersion: "0.1.14",
        date: "20261207",
        runNumber: "42",
        releaseVersion: "v0.1.15",
      }),
    ).toBe("0.1.15");
    expect(
      resolveForkReleaseVersion({
        channel: "stable",
        manifestVersion: "0.1.14",
        date: "20261207",
        runNumber: "42",
        eventName: "push",
        refName: "v0.1.14",
      }),
    ).toBe("0.1.14");

    for (const invalid of ["", "0.1", "v0.1.14", "0.1.14.1", "not-a-version"]) {
      expect(() => resolveForkPrereleaseBaseVersion(invalid)).toThrow(
        "Invalid release base version",
      );
      expect(() =>
        resolveForkReleaseVersion({
          channel: "nightly",
          manifestVersion: invalid,
          date: "20261207",
          runNumber: "42",
        }),
      ).toThrow("Invalid release base version");
    }

    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const manifestVersions = new Set(
      releasePackageFiles.map(
        (file) =>
          (
            JSON.parse(NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8")) as {
              version: string;
            }
          ).version,
      ),
    );
    expect([...manifestVersions]).toEqual([serverPackage.version]);
    expect(() => resolveForkPrereleaseBaseVersion(serverPackage.version)).not.toThrow();
  });
  it("protects the private t3 workspace and exact public allowlist", () => {
    expect(serverPackage.private).toBe(true);
    expect(FORK_NPM_PACKAGES).toEqual(["shuv2code"]);
    expect(assertForkNpmSet(manifests(), "1.2.3")).toHaveLength(1);
    for (const override of [
      { name: "t3" },
      { name: "@t3code/t3-linux-x64" },
      { name: "@s2code/t3-linux-x64" },
      { name: "@s2code/cli" },
      { private: true },
      { version: "1.2.4" },
      { repository: { url: "https://github.com/pingdotgg/t3code" } },
    ])
      expect(() => assertForkNpmManifest({ ...manifests()[0], ...override }, "1.2.3")).toThrow(
        "allowlist",
      );
    expect(() => assertForkNpmSet([], "1.2.3")).toThrow("Exactly the shuv2code launcher");
    expect(() => assertForkNpmSet([...manifests(), ...manifests()], "1.2.3")).toThrow(
      "Exactly the shuv2code launcher",
    );
    for (const dependencies of [
      { optionalDependencies: { "@s2code/t3-linux-x64": "1.2.3" } },
      { dependencies: { "@s2code/t3-linux-x64": "1.2.3" } },
    ])
      expect(() => assertForkNpmManifest({ ...manifests()[0], ...dependencies }, "1.2.3")).toThrow(
        "no dependencies",
      );
  });
  it("moves latest with nightly, keeps preview off it, and permits only matching staging tags", () => {
    // The fork ships nightly only, so nightly owns `latest` as well.
    const nightly = plan("nightly", "1.2.3-nightly.20261014.1");
    expect(nightly.distTags).toEqual(["nightly", "latest"]);
    expect(nightly.distTag).toBe("nightly");
    const preview = plan("preview", "1.2.3-preview.20261014.1");
    expect(preview.distTags).toEqual(["preview"]);
    expect(plan().distTags).toEqual(["latest"]);
    expect(() => assertForkDistTag(preview.version, "latest")).toThrow();
    expect(() => assertForkDistTag(nightly.version, "latest")).not.toThrow();
    for (const value of [nightly, preview]) {
      expect(() => assertForkDistTag(value.version, value.distTag)).not.toThrow();
      expect(() => assertForkDistTag(value.version, value.stagingTag)).not.toThrow();
    }
  });
  it("emits #272-compatible index entries only for complete non-preview public releases", () => {
    const value = plan();
    const common = [
      ...desktopAssetGroups(value.version).map((group) => group[0]!),
      ...value.feedAssets,
      "SHA256SUMS",
      "release.json",
    ];
    const release = {
      tag_name: value.tag,
      draft: false,
      assets: [...common, ...value.cliAssets].map((name) => ({ name })),
    };
    expect(
      forkReleaseIndex([
        release,
        { ...release, draft: true },
        { ...release, tag_name: "v1.2.3-preview.20261014.1" },
        { ...release, assets: [] },
        {
          ...release,
          assets: release.assets.filter(({ name }) => !name.endsWith("-win32-x64.zip")),
        },
      ]),
    ).toEqual([{ tag_name: "v1.2.3", draft: false }]);
    for (const archiveName of [cliArchivePreviousFileName, cliArchiveLegacyFileName]) {
      const historical = {
        ...release,
        assets: [
          ...common,
          ...CLI_ARCHIVE_PLATFORM_KEYS.map((key) => archiveName(value.version, key)),
        ].map((name) => ({ name })),
      };
      expect(forkReleaseIndex([historical])).toEqual([{ tag_name: "v1.2.3", draft: false }]);
    }
  });
  it("keeps AUR AppImage sources in the desktop release asset set", () => {
    const stableRecipe = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "../../packaging/aur/s2code-bin/PKGBUILD"),
      "utf8",
    );
    const nightlyRecipe = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "../../packaging/aur/s2code-nightly-bin/PKGBUILD"),
      "utf8",
    );
    expect(stableRecipe).toContain('_appimage="S2Code-${pkgver}-x86_64.AppImage"');
    expect(nightlyRecipe).toContain('_appimage="S2Code-${_release_version}-x86_64.AppImage"');
    expect(desktopAssetGroups("1.2.3").flat()).toContain("S2Code-1.2.3-x86_64.AppImage");
  });
  it("makes the release public before npm, and promotes only a version npm shows", async () => {
    const order: string[] = [];
    const steps = [
      "ensureDraft",
      "uploadBinaries",
      "verifyBinaries",
      "uploadFeeds",
      "verifyCompleteRelease",
      "publishRelease",
      "publishIndex",
      "publishNpm",
      "checkNpm",
      "promoteNpmTags",
    ] as const;
    const operations = (check: NpmCheck = { status: "visible" }) =>
      Object.fromEntries(
        steps.map((step) => [
          step,
          async () => {
            order.push(step);
            return step === "checkNpm" ? check : undefined;
          },
        ]),
      ) as Parameters<typeof publishForkReleaseSequence>[0];
    expect(await publishForkReleaseSequence(operations())).toEqual({ status: "promoted" });
    expect(order).toEqual(steps);
    for (const check of [
      { status: "pending" },
      { status: "failed", error: "GET fixture failed (HTTP 503)." },
    ] as const) {
      order.length = 0;
      expect(await publishForkReleaseSequence(operations(check))).toEqual(check);
      expect(order).toEqual(steps.slice(0, -1));
    }
    for (const blocked of ["verifyBinaries", "verifyCompleteRelease", "publishRelease"]) {
      order.length = 0;
      await expect(
        publishForkReleaseSequence({
          ...operations(),
          [blocked]: async () => {
            order.push(blocked);
            throw new Error("fixture failure");
          },
        }),
      ).rejects.toThrow("fixture failure");
      expect(order).not.toContain("publishNpm");
      expect(order).not.toContain("promoteNpmTags");
    }
  });
  it("validates public Connect release variables all-or-nothing, verifies Ed25519 SPKI mint key, and rejects upstream targets", () => {
    expect(resolveForkConnectReleaseConfig({})).toEqual({
      enabled: false,
      relayUrl: "",
      cloudMintPublicKey: "",
      clerkPublishableKey: "",
      clerkJwtTemplate: "",
      clerkCliOAuthClientId: "",
      hostedAppUrl: "",
    });
    const ed25519 = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const rsa = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const escapedMintKey = ed25519.publicKey.trim().replaceAll("\n", "\\n");
    const complete = {
      T3CODE_RELAY_URL: "https://relay.s2code.dev",
      T3CODE_CLOUD_MINT_PUBLIC_KEY: ed25519.publicKey,
      T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("clerk.s2code.dev$")}`,
      T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_123",
    };
    expect(resolveForkConnectReleaseConfig(complete)).toEqual({
      enabled: true,
      relayUrl: "https://relay.s2code.dev",
      cloudMintPublicKey: escapedMintKey,
      clerkPublishableKey: complete.T3CODE_CLERK_PUBLISHABLE_KEY,
      clerkJwtTemplate: "t3-relay",
      clerkCliOAuthClientId: "oauth_client_123",
      hostedAppUrl: "",
    });
    expect(
      resolveForkConnectReleaseConfig({
        ...complete,
        T3CODE_CLOUD_MINT_PUBLIC_KEY: escapedMintKey,
        T3CODE_HOSTED_APP_URL: "https://app.s2code.dev",
      }).hostedAppUrl,
    ).toBe("https://app.s2code.dev");
    expect(() =>
      resolveForkConnectReleaseConfig({ T3CODE_RELAY_URL: complete.T3CODE_RELAY_URL }),
    ).toThrow("T3CODE_CLOUD_MINT_PUBLIC_KEY");
    expect(() =>
      resolveForkConnectReleaseConfig({ T3CODE_HOSTED_APP_URL: "https://app.s2code.dev" }),
    ).toThrow("Incomplete Connect public configuration");
    expect(() =>
      resolveForkConnectReleaseConfig({ ...complete, T3CODE_RELAY_URL: "https://relay.t3.codes" }),
    ).toThrow("T3CODE_RELAY_URL");
    expect(() =>
      resolveForkConnectReleaseConfig({
        ...complete,
        T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("clerk.t3.codes$")}`,
      }),
    ).toThrow("T3CODE_CLERK_PUBLISHABLE_KEY");
    for (const badKey of [ed25519.privateKey, rsa.publicKey, "not-a-pem"]) {
      expect(() =>
        resolveForkConnectReleaseConfig({ ...complete, T3CODE_CLOUD_MINT_PUBLIC_KEY: badKey }),
      ).toThrow("T3CODE_CLOUD_MINT_PUBLIC_KEY");
    }
  });
});
