// oxlint-disable effecttsgo/node-builtin-import -- verifies committed iOS OTA manifest and script.
/// <reference types="node" />

import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const appDir = NodePath.resolve(import.meta.dirname, "..");
const iosDir = NodePath.join(appDir, "ios");
const manifestPath = NodePath.join(iosDir, "ota-manifest.json");
const pbxprojPath = NodePath.join(iosDir, "ReactNitro.xcodeproj/project.pbxproj");
const releaseScriptPath = NodePath.join(appDir, "scripts/ios-ota-release.sh");

interface OtaExtensionManifest {
  readonly bundleId: string;
  readonly allowedEntitlements: Record<string, string | ReadonlyArray<string>>;
}

interface OtaManifest {
  readonly slug: string;
  readonly lane: string;
  readonly teamId: string;
  readonly bundleId: string;
  readonly allowedEntitlements: Record<string, string | ReadonlyArray<string>>;
  readonly extensions: ReadonlyArray<OtaExtensionManifest>;
  readonly channel: string;
  readonly expectedApsEnvironment: string;
}

const parseReleaseTargetSettings = (pbxproj: string, targetName: string) => {
  const header = `/* Release configuration for PBXNativeTarget "${targetName}" */ = {`;
  const start = pbxproj.indexOf(header);
  assert.isAtLeast(start, 0, `Missing Release configuration block for ${targetName}`);
  const end = pbxproj.indexOf("name = Release;", start);
  assert.isAtLeast(end, start, `Unterminated Release configuration block for ${targetName}`);
  const block = pbxproj.slice(start, end);

  const readSetting = (key: string) => {
    const match = block.match(new RegExp(`\\b${key}\\s*=\\s*([^;]+);`));
    assert.isDefined(match?.[1], `Missing ${key} in ${targetName} Release settings`);
    return match[1].trim().replace(/^"(.*)"$/, "$1");
  };

  return {
    bundleId: readSetting("PRODUCT_BUNDLE_IDENTIFIER"),
    teamId: readSetting("DEVELOPMENT_TEAM"),
    entitlementsPath: readSetting("CODE_SIGN_ENTITLEMENTS"),
  };
};

type EntitlementValue = string | ReadonlyArray<string>;

const parsePlistEntitlements = (plistXml: string): Record<string, EntitlementValue> => {
  const entries: Record<string, EntitlementValue> = {};
  for (const keyMatch of plistXml.matchAll(/<key>([^<]+)<\/key>/g)) {
    const key = keyMatch[1]!;
    const rest = plistXml.slice(keyMatch.index + keyMatch[0].length);
    const valMatch = rest.match(/^\s*(?:<string>([^<]*)<\/string>|<array>([\s\S]*?)<\/array>)/);
    assert.isNotNull(valMatch, `Unsupported plist value type for entitlement key ${key}`);
    if (valMatch![1] !== undefined) {
      entries[key] = valMatch![1];
    } else {
      const items = Array.from(valMatch![2]!.matchAll(/<string>([^<]*)<\/string>/g), (m) => m[1]!);
      const leftover = valMatch![2]!.replaceAll(/<string>[^<]*<\/string>/g, "").trim();
      assert.strictEqual(leftover, "", `Unsupported array element for entitlement key ${key}`);
      entries[key] = items;
    }
  }
  return entries;
};

const normalizeEntitlementValue = (
  value: EntitlementValue,
  teamId: string,
  bundleId: string,
): EntitlementValue => {
  const replaceVars = (raw: string) =>
    raw
      .replaceAll("$(AppIdentifierPrefix)", `${teamId}.`)
      .replaceAll("$(PRODUCT_BUNDLE_IDENTIFIER)", bundleId);
  return typeof value === "string" ? replaceVars(value) : value.map(replaceVars);
};

it("keeps ota-manifest.json aligned with ReactNitro Release targets and entitlements", () => {
  const rawManifest = NodeFS.readFileSync(manifestPath, "utf8");
  assert.notInclude(rawManifest, "dev.shuv.shuv2code.nightly");

  const manifest = JSON.parse(rawManifest) as OtaManifest;
  const pbxproj = NodeFS.readFileSync(pbxprojPath, "utf8");

  assert.strictEqual(manifest.slug, "s2code-nitro");
  assert.strictEqual(manifest.lane, "explicit");
  assert.strictEqual(manifest.teamId, "7H54B326YZ");
  assert.strictEqual(manifest.channel, "adhoc");
  assert.strictEqual(manifest.expectedApsEnvironment, "production");
  assert.strictEqual(manifest.allowedEntitlements["aps-environment"], "production");
  assert.deepStrictEqual(
    Array.from(pbxproj.matchAll(/APP_DISPLAY_NAME = "([^"]+)";/g), (match) => match[1]).toSorted(),
    [
      "s2code Nitro",
      "s2code Nitro",
      "s2code Nitro Dev",
      "s2code Nitro Dev",
      "s2code Nitro Dev Widgets",
      "s2code Nitro Widgets",
    ],
  );

  const appTarget = parseReleaseTargetSettings(pbxproj, "ReactNitro");
  const widgetTarget = parseReleaseTargetSettings(pbxproj, "ReactNitroWidgets");
  const shareTarget = parseReleaseTargetSettings(pbxproj, "ReactNitroShare");

  assert.strictEqual(appTarget.bundleId, "dev.shuv.s2code.nitro");
  assert.strictEqual(widgetTarget.bundleId, "dev.shuv.s2code.nitro.widget");
  assert.strictEqual(shareTarget.bundleId, "dev.shuv.s2code.nitro.share");

  assert.strictEqual(manifest.bundleId, appTarget.bundleId);
  assert.strictEqual(appTarget.teamId, manifest.teamId);
  assert.strictEqual(widgetTarget.teamId, manifest.teamId);
  assert.strictEqual(shareTarget.teamId, manifest.teamId);

  assert.deepStrictEqual(
    manifest.extensions.map((ext) => ext.bundleId),
    [widgetTarget.bundleId, shareTarget.bundleId],
  );

  const checkEntitlements = (
    entitlementsRelativePath: string,
    targetBundleId: string,
    allowed: Record<string, EntitlementValue>,
  ) => {
    const plist = NodeFS.readFileSync(NodePath.join(iosDir, entitlementsRelativePath), "utf8");
    const parsed = parsePlistEntitlements(plist);
    assert.deepStrictEqual(
      Object.keys(allowed).toSorted(),
      Object.keys(parsed).toSorted(),
      `Entitlement keys drift for ${entitlementsRelativePath}`,
    );

    for (const [key, sourceValue] of Object.entries(parsed)) {
      const normalized = normalizeEntitlementValue(sourceValue, manifest.teamId, targetBundleId);
      if (key === "aps-environment") {
        // Source entitlements use development for Xcode local runs; ad-hoc OTA profiles sign with production.
        assert.strictEqual(normalized, "development");
        assert.strictEqual(allowed[key], manifest.expectedApsEnvironment);
      } else {
        assert.deepStrictEqual(
          allowed[key],
          normalized,
          `Entitlement value drift for ${entitlementsRelativePath} -> ${key}`,
        );
      }
    }
  };

  checkEntitlements(appTarget.entitlementsPath, appTarget.bundleId, manifest.allowedEntitlements);
  checkEntitlements(
    widgetTarget.entitlementsPath,
    widgetTarget.bundleId,
    manifest.extensions[0]!.allowedEntitlements,
  );
  checkEntitlements(
    shareTarget.entitlementsPath,
    shareTarget.bundleId,
    manifest.extensions[1]!.allowedEntitlements,
  );
});

it("keeps ios-ota-release.sh free of Nightly references, automatic provisioning updates, and syntax errors", () => {
  const stat = NodeFS.statSync(releaseScriptPath);
  assert.isTrue((stat.mode & 0o111) !== 0, "ios-ota-release.sh must be executable");

  const script = NodeFS.readFileSync(releaseScriptPath, "utf8");
  assert.notInclude(script, "-allowProvisioningUpdates");
  assert.notInclude(script, "dev.shuv.shuv2code.nightly");

  const syntax = NodeChildProcess.spawnSync("bash", ["-n", releaseScriptPath], {
    encoding: "utf8",
  });
  assert.strictEqual(syntax.status, 0, syntax.stderr || "bash -n failed");

  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nitro-ota-test-"));
  try {
    const fakeBin = NodePath.join(tmpDir, "ios-ota-release");
    NodeFS.writeFileSync(fakeBin, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    const fakeManifest = NodePath.join(tmpDir, "manifest.json");
    const fakeFile = NodePath.join(tmpDir, "empty.json");
    NodeFS.writeFileSync(
      fakeManifest,
      JSON.stringify({ slug: "other", bundleId: "dev.shuv.other" }),
    );
    NodeFS.writeFileSync(fakeFile, "{}");
    const rejected = NodeChildProcess.spawnSync(
      releaseScriptPath,
      ["--manifest", fakeManifest, "--profiles", fakeFile, "--devices", fakeFile],
      { encoding: "utf8", env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH ?? ""}` } },
    );
    assert.notStrictEqual(rejected.status, 0);
    assert.include(rejected.stderr, "Refusing non-Nitro manifest");
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});
