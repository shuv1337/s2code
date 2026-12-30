// oxlint-disable effecttsgo/node-builtin-import -- verifies committed iOS OTA manifest and script.
/// <reference types="node" />

import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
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

const parsePlistEntitlementKeys = (plistXml: string): ReadonlyArray<string> =>
  Array.from(plistXml.matchAll(/<key>([^<]+)<\/key>/g), (match) => match[1]!).toSorted();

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

  const checkEntitlementKeys = (
    entitlementsRelativePath: string,
    allowed: Record<string, string | ReadonlyArray<string>>,
  ) => {
    const plist = NodeFS.readFileSync(NodePath.join(iosDir, entitlementsRelativePath), "utf8");
    assert.deepStrictEqual(
      Object.keys(allowed).toSorted(),
      parsePlistEntitlementKeys(plist),
      `Entitlement keys drift for ${entitlementsRelativePath}`,
    );
  };

  checkEntitlementKeys(appTarget.entitlementsPath, manifest.allowedEntitlements);
  checkEntitlementKeys(widgetTarget.entitlementsPath, manifest.extensions[0]!.allowedEntitlements);
  checkEntitlementKeys(shareTarget.entitlementsPath, manifest.extensions[1]!.allowedEntitlements);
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
});
