// oxlint-disable effecttsgo/node-builtin-import -- Execute checked-in guard/signature steps with offline fixtures, never GitHub or signing services.
import { describe, expect, it, vi } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import * as NodeChildProcess from "node:child_process";
import { desktopAssetGroups } from "./lib/fork-release.ts";

const workflow = NodeFS.readFileSync(
  new URL("../.github/workflows/release.yml", import.meta.url),
  "utf8",
);
const desktop = NodeFS.readFileSync(
  new URL("../.github/workflows/release-desktop.yml", import.meta.url),
  "utf8",
);
const due = workflow.split("  due:\n")[1]!.split("\n  preflight:")[0]!;
const publishSection = workflow.split("  publish:\n")[1]!.split("\n  promote:\n")[0]!;
const promoteSection = workflow.split("\n  promote:\n")[1]!.split("\n  windows_missing:")[0]!;
const stepBlock = (job: string, name: string) =>
  job.split(`      - name: ${name}\n`)[1]!.split("\n      - ")[0]!;
/** A step's shell script, from a block or a one-line `run:`. */
const stepScript = (job: string, name: string) => {
  const step = stepBlock(job, name);
  const block = step.split("        run: |\n")[1];
  return block === undefined
    ? step.split("        run: ")[1]!.split("\n")[0]!
    : block.replace(/^ {10}/gm, "");
};
/** Runs a step with GitHub's default shell for run steps. */
const runStep = (
  job: string,
  name: string,
  root: string,
  bin: string,
  env: Record<string, string>,
) =>
  NodeChildProcess.spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(job, name)],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${NodePath.delimiter}${process.env.PATH}`,
        GITHUB_REPOSITORY: "shuv1337/s2code",
        ...env,
      },
    },
  );
/** Permissions and env of a job, split on `env:`. */
const jobAccess = (job: string) => {
  const [permissions, env] = job
    .split("    permissions:\n")[1]!
    .split("    steps:\n")[0]!
    .split("    env:\n");
  return { permissions: permissions!.trimEnd().split("\n"), env: env!.trimEnd().split("\n") };
};

describe("fork workflow gates", () => {
  it("keeps OIDC signing opt-in and restricted to the trusted release source", () => {
    const readWorkflow = (name: string) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../.github/workflows", name), "utf8");
    expect(readWorkflow("release.yml")).toContain(
      "vars.AZURE_SIGNING_RELEASE_ENABLED == 'true' && vars.AZURE_SIGNING_AUTH || ''",
    );
    const build = readWorkflow("release-desktop.yml");
    expect(build).toContain("github.repository == 'shuv1337/s2code' &&");
    expect(build).toContain(
      "(!(inputs.platform == 'win' && inputs.win_signed) || (inputs.release_publication &&",
    );
    expect(build).toContain(
      `contains(fromJSON('["schedule","workflow_dispatch"]'), github.event_name) &&`,
    );
    expect(build).toContain("github.ref == 'refs/heads/main' && inputs.ref == github.sha");
    expect(build).toContain(
      "environment: ${{ inputs.platform == 'win' && inputs.win_signed && 'fork-release' || '' }}",
    );
    const smoke = readWorkflow("windows-signing-smoke.yml");
    expect(smoke).toContain(
      "github.repository == 'shuv1337/s2code' && github.ref == 'refs/heads/main'",
    );
    expect(smoke).toContain("environment: fork-release");
    expect(smoke).not.toMatch(/contents: write|upload-artifact|gh release/);
  });

  it("checks a not-due nightly without entering a protected environment", async () => {
    expect(due).not.toContain("environment:");
    expect(due).toContain("contents: read");
    expect(workflow.split("  preflight:\n")[1]!.split("\n  build_bundle:")[0]).toContain(
      "if: needs.due.outputs.due == 'true'",
    );
    const script = due.split("          script: |\n")[1]!.replace(/^            /gm, "");
    const execute = new Function(
      "require",
      "github",
      "context",
      "core",
      `return (async()=>{${script}})();`,
    );
    const outputs: Record<string, string> = {};
    const notices: string[] = [];
    const github = {
      graphql: async () => ({
        repository: {
          releases: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isDraft: false,
                tagName: "v1.2.3-nightly.20261014.1",
                publishedAt: "2026-10-14T06:00:00.000Z",
              },
            ],
          },
        },
      }),
      rest: {
        repos: {
          compareCommitsWithBasehead: async () => ({ data: { status: "identical" } }),
        },
      },
    };
    const context = {
      eventName: "schedule",
      ref: "refs/heads/main",
      sha: "ab".repeat(20),
      repo: { owner: "shuv1337", repo: "s2code" },
      payload: { repository: { default_branch: "main" } },
    };
    const core = {
      setOutput: (key: string, value: string) => {
        outputs[key] = value;
      },
      notice: (value: string) => notices.push(value),
      info: () => {},
    };
    const require = NodeModule.createRequire(new URL("../package.json", import.meta.url));
    // The latest nightly went out an hour ago, inside the release interval.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse("2026-10-14T07:00:00.000Z"));
      await execute(require, github, context, core);
      expect(outputs).toEqual({ allowed_ref: "true", due: "false" });
      expect(notices.join(" ")).toContain("No release needed");
      await execute(require, github, { ...context, ref: "refs/heads/feature" }, core);
      expect(outputs).toEqual({ allowed_ref: "false", due: "false" });
    } finally {
      vi.useRealTimers();
    }
    const publish = workflow.split("  publish:\n")[1]!;
    expect(publish).toContain("needs.due.outputs.allowed_ref == 'true'");
    expect(publish).toContain("github.event.repository.default_branch");
    expect(publish).not.toContain("refs/tags/");
    expect(workflow).not.toContain("\n  prepare:\n");
    expect(publish).toContain(
      "needs: [due, preflight, desktop, desktop_win_x64, mac_arm64_ready, nitro_android]",
    );
    for (const gate of ["desktop", "mac_arm64_ready"])
      expect(publish).toContain(`needs.${gate}.result == 'success'`);
    // A failed Windows or Nitro Android build must not block publishing.
    expect(publish.split("    runs-on:")[0]).not.toContain("desktop_win_x64.result");
    expect(publish.split("    runs-on:")[0]).not.toContain("nitro_android.result");
    // Folding prepare in must not widen what the publisher's steps can reach.
    const publishJob = publish.split("    steps:\n")[0]!;
    expect(publishJob).toContain("    environment: fork-release\n");
    expect(publishJob.split("    permissions:\n")[1]!.trimEnd().split("\n")).toEqual([
      "      contents: write",
      "      actions: read",
      "      id-token: write",
      "    env:",
      "      GITHUB_DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}",
      "      GH_TOKEN: ${{ github.token }}",
      "      FORK_NPM_TRUSTED_PUBLISHING_READY: ${{ vars.FORK_NPM_TRUSTED_PUBLISHING_READY }}",
      '      NPM_TOKEN: ""',
      '      NODE_AUTH_TOKEN: ""',
    ]);
    expect(publish).not.toContain("fork-release.ts prepare");
    expect(publish).toContain(
      "WINDOWS_BUILT: ${{ steps.windows.outputs.built }}\n        run: node scripts/fork-release.ts publish --execute",
    );
    // Promote-only moves dist-tags with the publisher's OIDC identity; contents: write
    // only claims its Discord follow-up.
    const promote = promoteSection;
    expect(due).toContain("&& !inputs.promote_version");
    expect(promote).toContain(
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    );
    expect(promote).toContain("    environment: fork-release\n");
    expect(jobAccess(promote)).toEqual({
      permissions: [
        "      # Only for the Discord claim ref; the tags move through OIDC.",
        "      contents: write",
        "      id-token: write",
      ],
      env: jobAccess(publishSection).env,
    });
    expect(promote).toContain("run: node scripts/fork-release.ts promote --execute");
  });
  it.each([true, false])(
    "decides from the Windows installer what ships, builds npm and announces it (installer present: %s)",
    (present) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-windows-built-"));
      try {
        const version = "1.2.3-nightly.20261014.1";
        const assets = NodePath.join(root, "prepared/release-assets");
        const bin = NodePath.join(root, "bin");
        NodeFS.mkdirSync(assets, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(root, ".github/scripts"), { recursive: true });
        NodeFS.copyFileSync(
          new URL("../.github/scripts/notify-discord-release.sh", import.meta.url),
          NodePath.join(root, ".github/scripts/notify-discord-release.sh"),
        );
        // Stand-ins for the tools these steps reach the network or the builder through.
        NodeFS.mkdirSync(bin);
        for (const [name, body] of [
          ["node", `printf '%s\\n' "$@" > "${root}/node-args"`],
          ["gh", "exit 0"],
          ["git", "echo 0000000000000000000000000000000000000000"],
          [
            "curl",
            `while [ $# -gt 0 ]; do if [ "$1" = --data ]; then printf '%s' "$2" > "${root}/discord.json"; fi; shift; done; printf 204`,
          ],
        ])
          NodeFS.writeFileSync(NodePath.join(bin, name!), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
        const installer = desktopAssetGroups(version)
          .flat()
          .find((name) => name.endsWith(".exe"))!;
        if (present) NodeFS.writeFileSync(NodePath.join(assets, installer), "installer");
        // The Windows job uploads its CLI archive before it can fail.
        const strayArchive = NodePath.join(assets, `s2code-${version}-win32-x64.zip`);
        NodeFS.writeFileSync(strayArchive, "archive");
        const output = NodePath.join(root, "github-output");
        const step = (name: string, env: Record<string, string>) =>
          runStep(publishSection, name, root, bin, {
            RELEASE_VERSION: version,
            GITHUB_OUTPUT: output,
            ...env,
          });
        const check = step("Check whether Windows x64 built", {});
        expect(check.status, check.stderr).toBe(0);
        expect(NodeFS.readFileSync(output, "utf8")).toBe(`built=${present}\n`);
        expect(NodeFS.existsSync(strayArchive)).toBe(present);

        const build = step("Build the shuv2code npm launcher from the verified-source archives", {
          WINDOWS_BUILT: String(present),
        });
        expect(build.status, build.stderr).toBe(0);
        const nodeArgs = NodeFS.readFileSync(NodePath.join(root, "node-args"), "utf8").split("\n");
        expect(nodeArgs[0]).toBe("scripts/build-npm-launcher.ts");
        expect(nodeArgs.includes("--allow-missing")).toBe(!present);

        const announce = step("Announce the release on Discord", {
          WINDOWS_BUILT: String(present),
          DISCORD_RELEASE_WEBHOOK_URL: "https://discord.invalid/fixture",
          FORK_NPM_TRUSTED_PUBLISHING_READY: "true",
          // Covers both npm outcomes across the two cases.
          NPM_STATUS: present ? "promoted" : "pending",
        });
        expect(announce.status, announce.stderr).toBe(0);
        const content = (
          JSON.parse(NodeFS.readFileSync(NodePath.join(root, "discord.json"), "utf8")) as {
            content: string;
          }
        ).content.split("\n");
        expect(
          content.some((line) => line.startsWith("npm: ") && line.includes("/shuv2code/")),
        ).toBe(true);
        expect(
          content.includes(
            "windows: not built; npx shuv2code is unavailable on Windows for this version",
          ),
        ).toBe(!present);
        expect(
          content.includes(
            "npm: pending review; the dist-tags stay on the previous version until it is promoted",
          ),
        ).toBe(!present);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it("posts one npm follow-up once the dist-tags move, from a publish re-run or a promotion", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-npm-followup-"));
    try {
      const version = "1.2.3-nightly.20261014.1";
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(NodePath.join(root, ".github/scripts"), { recursive: true });
      for (const script of ["notify-discord-release.sh", "announce-npm-promotion.sh"])
        NodeFS.copyFileSync(
          new URL(`../.github/scripts/${script}`, import.meta.url),
          NodePath.join(root, ".github/scripts", script),
        );
      const refs = NodePath.join(root, "refs");
      const posts = NodePath.join(root, "posts");
      for (const [name, body] of [
        // Like GitHub, a claim ref can be created once.
        [
          "gh",
          `ref=""; for a in "$@"; do case "$a" in ref=*) ref="\${a#ref=}";; esac; done
if [ -f "${refs}" ] && grep -qxF "$ref" "${refs}"; then echo '{"message":"Reference already exists"}' >&2; exit 1; fi
echo "$ref" >> "${refs}"`,
        ],
        ["git", "echo 0000000000000000000000000000000000000000"],
        [
          "curl",
          `while [ $# -gt 0 ]; do if [ "$1" = --data ]; then printf '%s\\n' "$2" >> "${posts}"; fi; shift; done; printf 204`,
        ],
      ])
        NodeFS.writeFileSync(NodePath.join(bin, name!), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      const env = {
        DISCORD_RELEASE_WEBHOOK_URL: "https://discord.invalid/fixture",
        FORK_NPM_TRUSTED_PUBLISHING_READY: "true",
        WINDOWS_BUILT: "true",
        RELEASE_VERSION: version,
        PROMOTE_VERSION: version,
      };
      const run = (job: string, name: string, extra: Record<string, string> = {}) => {
        const result = runStep(job, name, root, bin, { ...env, ...extra });
        expect(result.status, result.stderr).toBe(0);
      };
      const sent = () =>
        NodeFS.existsSync(posts)
          ? NodeFS.readFileSync(posts, "utf8")
              .split("\n")
              .filter(Boolean)
              .map((line) => (JSON.parse(line) as { content: string }).content)
          : [];
      // The registry answered only errors, so the release post carries the last one.
      run(publishSection, "Announce the release on Discord", {
        NPM_STATUS: "failed",
        NPM_ERROR: "GET https://registry.npmjs.org/shuv2code/fixture failed (HTTP 503).",
      });
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toContain(
        "npm: check failed (GET https://registry.npmjs.org/shuv2code/fixture failed (HTTP 503).); the dist-tags stay on the previous version until it is promoted",
      );
      // A publish re-run that promotes posts the follow-up; the release post is not repeated.
      run(publishSection, "Announce the release on Discord", { NPM_STATUS: "promoted" });
      run(publishSection, "Announce the npm promotion on Discord");
      expect(sent()).toHaveLength(2);
      expect(sent()[1]).toContain(`**S2Code npm v${version}** is out`);
      expect(sent()[1]).toContain(`/shuv2code/v/${version}`);
      // A later promotion of the same version stays quiet.
      run(promoteSection, "Announce the npm promotion on Discord");
      expect(sent()).toHaveLength(2);
      expect(NodeFS.readFileSync(refs, "utf8").split("\n").filter(Boolean)).toEqual([
        `refs/discord-announced/v${version}`,
        `refs/discord-announced/v${version}-npm`,
      ]);
      // A release post that already says npm is live claims the follow-up too.
      NodeFS.rmSync(refs);
      run(publishSection, "Announce the release on Discord", { NPM_STATUS: "promoted" });
      run(promoteSection, "Announce the npm promotion on Discord");
      expect(sent()).toHaveLength(3);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
  it("turns the run red without blocking publish when Windows did not build", () => {
    const job = workflow.split("\n  windows_missing:\n")[1]!;
    expect(job).toContain("    needs: publish\n");
    expect(job).toContain("    if: always() && needs.publish.outputs.windows_built == 'false'\n");
    expect(job).toContain("exit 1");
    expect(workflow).toContain("      windows_built: ${{ steps.windows.outputs.built }}\n");
    // Only the Windows caller opts out of failing the run.
    expect(desktop).toContain("    continue-on-error: ${{ inputs.win_optional }}\n");
    expect(workflow.match(/win_optional: true/g)).toHaveLength(1);
    expect(workflow.split("  desktop_win_x64:\n")[1]!.split("\n  desktop_mac_arm64:")[0]).toContain(
      "win_optional: true",
    );
  });
  it("builds the Nitro Android APK on a free runner and never lets it block publish", () => {
    const job = workflow.split("\n  nitro_android:\n")[1]!.split("\n  nitro_ios_testflight:\n")[0]!;
    expect(job).toContain("    runs-on: ubuntu-24.04\n");
    expect(job).toContain("    continue-on-error: true\n");
    expect(job).not.toContain("environment:");
    expect(job).toContain("s2code-nitro-android-$VERSION.apk");
    expect(job).toContain("      built: ${{ steps.upload.outcome == 'success' }}\n");
    expect(publishSection).toContain("if: needs.nitro_android.outputs.built == 'true'");
    const build = job.split("      - name: Build Nitro Android APK\n")[1]!.split("\n      - ")[0]!;
    for (const [name, output] of [
      ["MOBILE_RELAY_URL", "relay_url"],
      ["EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "clerk_publishable_key"],
      ["EXPO_PUBLIC_CLERK_JWT_TEMPLATE", "clerk_jwt_template"],
    ])
      expect(build).toContain(`${name}: \${{ needs.preflight.outputs.${output} }}`);
    expect(build.split("        with:")[0]).not.toContain("secrets.");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nitro-android-key-"));
    try {
      const output = NodePath.join(root, "github-output");
      const check = runStep(job, "Check for the release key", root, root, {
        KEYSTORE: "",
        GITHUB_OUTPUT: output,
      });
      expect(check.status, check.stderr).toBe(0);
      expect(NodeFS.readFileSync(output, "utf8")).toBe("present=false\n");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
  it("uploads both iOS apps to TestFlight in parallel without holding up publish", () => {
    const nitroIos = workflow
      .split("\n  nitro_ios_testflight:\n")[1]!
      .split("\n  mobile_ios_testflight:\n")[0]!;
    const mobileIos = workflow
      .split("\n  mobile_ios_testflight:\n")[1]!
      .split("\n  publish:\n")[0]!;
    for (const job of [nitroIos, mobileIos]) {
      expect(job).toContain("    needs: [preflight, mac_arm64_ready]\n");
      expect(job).toContain(
        "    if: always() && !cancelled() && needs.preflight.result == 'success' && needs.preflight.outputs.due == 'true'\n",
      );
      expect(job).toContain("    runs-on: shuvbot-macos\n");
      expect(job).not.toContain("macos-26");
      expect(job).toContain("    continue-on-error: true\n");
      expect(job).not.toContain("    environment:");
      expect(job).toContain("    permissions:\n      contents: read\n");
      expect(job).toContain("      - name: Check for App Store Connect credentials\n");
      expect(job).toContain("          APPLE_API_KEY: ${{ secrets.APPLE_API_KEY }}\n");
      expect(job).toContain("          APPLE_API_KEY_ID: ${{ secrets.APPLE_API_KEY_ID }}\n");
      expect(job).toContain("          APPLE_API_ISSUER: ${{ secrets.APPLE_API_ISSUER }}\n");
      const selectXcode = stepBlock(job, "Select the newest non-Beta Xcode 27");
      expect(selectXcode).toContain("/Applications/Xcode-27*.app");
      expect(selectXcode).toContain("/Applications/Xcode_27*.app");
      expect(selectXcode).toContain("*Beta*|*beta*");
      expect(selectXcode).toContain('DEVELOPER_DIR="$xcode/Contents/Developer"');
      expect(selectXcode).toContain('echo "DEVELOPER_DIR=$DEVELOPER_DIR" >> "$GITHUB_ENV"');
      expect(selectXcode).toContain("xcodebuild -version && swift --version");
      expect(selectXcode).not.toContain("sudo xcode-select");
      expect(job).not.toContain("Write App Store Connect auth key");
      expect(job).not.toContain("ASC_KEY_PATH");
      expect(job).not.toContain("NITRO_ASC_KEY_PATH");
      expect(job).not.toContain("Xcode_27.1.app");
      expect(job).not.toContain("ARK85ZXQ4Z");
      expect(job).not.toContain("com.t3tools.");
      expect(job).toContain("      - name: Checkout\n");
      expect(job).toContain("          ref: ${{ needs.preflight.outputs.ref }}\n");
      expect(job).toContain("          persist-credentials: false\n");
      expect(job).toContain("      - name: Drop checkout credentials\n");
      expect(job).toContain("      - name: Compare with the last upload\n");
      expect(job).toContain(
        "        if: steps.asc.outputs.present == 'true' && github.event_name == 'schedule'\n",
      );
      const buildNumberStep = stepBlock(job, "Compute next TestFlight build number");
      expect(buildNumberStep).toContain("APPLE_API_KEY: ${{ secrets.APPLE_API_KEY }}");
      expect(buildNumberStep).not.toContain("APPLE_API_KEY_PATH");
      const beforeArchive = job.split("      - name: Archive iOS app\n")[0]!;
      expect(beforeArchive).not.toContain("AuthKey_");
      expect(beforeArchive).not.toContain(".p8");
      expect(beforeArchive).not.toContain("umask 077");
      expect(job).toContain("      - name: Export and upload to TestFlight\n");
      const exportStep = stepBlock(job, "Export and upload to TestFlight");
      expect(exportStep).toContain("APPLE_API_KEY: ${{ secrets.APPLE_API_KEY }}");
      expect(exportStep).toContain('key_path="$RUNNER_TEMP/AuthKey_${APPLE_API_KEY_ID}.p8"');
      expect(exportStep).toContain('export_keychain="$RUNNER_TEMP/ios-export.keychain-db"');
      expect(exportStep).toContain("security list-keychains -d user");
      expect(exportStep).toContain(
        'security list-keychains -d user -s "$export_keychain" "${prev_keychains[@]}"',
      );
      expect(exportStep).toContain('export_keychain_password="$(openssl rand -hex 24)"');
      expect(exportStep).toContain(
        'security create-keychain -p "$export_keychain_password" "$export_keychain"',
      );
      expect(exportStep).toContain(
        'security unlock-keychain -p "$export_keychain_password" "$export_keychain"',
      );
      expect(exportStep).toContain("AppleWWDRCA-2030.cer");
      expect(exportStep).toContain("AppleWWDRCAG6.cer");
      expect(exportStep).toContain("AppleWWDRCAG4.cer");
      expect(exportStep).toContain("AppleWWDRCAG5.cer");
      expect(exportStep).toContain(
        "ea4757885538dd8cb59ff4556f676087d83c85e70902c122e42c0808b5bce14c",
      );
      expect(exportStep).toContain(
        "53fd008278e5a595fe1e908ae9c5e5675f26243264a5a6438c023e3ce2870760",
      );
      expect(exportStep).toContain('wwdr_download_dir="$RUNNER_TEMP/wwdr"');
      expect(exportStep).toContain("shasum -a 256");
      expect(exportStep).toContain('rm -rf "$RUNNER_TEMP/wwdr"');
      expect(exportStep).toContain('if ! PATH="/usr/bin:$PATH" xcodebuild -exportArchive');
      expect(exportStep).toContain("IDEDistributionPipeline.log");
      expect(exportStep).toContain("IDEDistribution.standard.log");
      expect(exportStep).toContain("error|trust|cert|CSSM|OSStatus|WWDR|4316");
      expect(exportStep).toContain('security import "$cer" -k "$export_keychain" -A');
      expect(exportStep).toContain(
        'echo "::warning::No WWDR intermediate certificate was imported from $wwdr_dir"',
      );
      expect(exportStep).toContain("trap cleanup EXIT");
      expect(exportStep).toContain('rm -f "$key_path"');
      expect(exportStep).toContain(
        'security delete-keychain "$export_keychain" 2>/dev/null || true',
      );
      expect(exportStep).toContain(
        'security list-keychains -d user -s "${prev_keychains[@]}" 2>/dev/null || true',
      );
      expect(exportStep.indexOf("AppleWWDRCA-2030.cer")).toBeLessThan(
        exportStep.indexOf("xcodebuild -exportArchive"),
      );
      expect(exportStep).toContain("umask 077");
      expect(exportStep).toContain("xcodebuild -exportArchive");
      expect(exportStep).toContain("-allowProvisioningUpdates");
      expect(exportStep).toContain('-authenticationKeyPath "$key_path"');
      expect(exportStep).toContain('-authenticationKeyID "$APPLE_API_KEY_ID"');
      expect(exportStep).toContain('-authenticationKeyIssuerID "$APPLE_API_ISSUER"');
      expect(exportStep).toContain("<key>destination</key>");
      expect(exportStep).toContain("<string>upload</string>");
      expect(exportStep).toContain("<string>app-store-connect</string>");
      expect(exportStep).toContain("<string>automatic</string>");
      expect(exportStep).toContain("<string>${team_id}</string>");
      expect(exportStep).toContain("<key>manageAppVersionAndBuildNumber</key>");
      expect(exportStep).toContain("<false/>");
      expect(exportStep).toContain("<key>uploadSymbols</key>");
      expect(exportStep).toContain("<true/>");
      expect(exportStep).not.toContain(".p12");
      expect(job).toContain('          team_id="${APPLE_TEAM_ID:-7H54B326YZ}"\n');
      const archiveStep = stepBlock(job, "Archive iOS app");
      for (const flag of [
        "CODE_SIGN_STYLE=Manual",
        'CODE_SIGN_IDENTITY="-"',
        'PROVISIONING_PROFILE_SPECIFIER=""',
        "PROVISIONING_PROFILE_REQUIRED=NO",
        "PROVISIONING_PROFILE_SUPPORTED=NO",
        "AD_HOC_CODE_SIGNING_ALLOWED=YES",
        "CODE_SIGNING_REQUIRED=NO",
        'DEVELOPMENT_TEAM="$team_id"',
        'AppIdentifierPrefix="${team_id}."',
        'CURRENT_PROJECT_VERSION="$NEXT_BUILD"',
      ]) {
        expect(archiveStep).toContain(flag);
      }
      expect(archiveStep).not.toContain("secrets.");
      expect(job).not.toContain("EXPO_TOKEN");
      expect(job).not.toContain("LOCAL_BUILD_NUMBER");
      const cleanup = stepBlock(job, "Clean up App Store Connect credentials");
      expect(cleanup).toContain("        if: always()\n");
      expect(cleanup).toContain("ExportOptions.plist");
      expect(cleanup).toContain("ios-export.keychain-db");
      expect(cleanup).toContain("AuthKey_*.p8");
      expect(job).toContain("record/uploaded-at");
      expect(job).toContain("30 * 24 * 3600");
      expect(job).toContain("NEXT_BUILD - 1");
    }

    // The iOS jobs upload directly and must never enter publish's needs.
    expect(publishSection).not.toContain("nitro_ios_testflight");
    expect(publishSection).not.toContain("mobile_ios_testflight");

    expect(nitroIos).toContain("      group: mobile-nitro-ios-testflight\n");
    expect(nitroIos).toContain("      cancel-in-progress: false\n");
    expect(nitroIos).toContain("    timeout-minutes: 60\n");
    expect(nitroIos).toContain("      - name: Setup Bun\n");
    expect(nitroIos).toContain("oven-sh/setup-bun@");
    expect(nitroIos).toContain("          install-args: --filter=@t3tools/mobile-nitro...\n");
    expect(nitroIos).toContain("      - name: Cache T3Markdown vendor\n");
    expect(nitroIos).toContain("      - name: Cache SwiftPM SourcePackages\n");
    expect(nitroIos).toContain("      - name: Cache Xcode compilation results\n");
    expect(nitroIos).toContain("          ASC_BUNDLE_ID: dev.shuv.s2code.nitro\n");
    expect(nitroIos).toContain(
      "          PBXPROJ_PATH: apps/mobile-nitro/ios/ReactNitro.xcodeproj/project.pbxproj\n",
    );
    expect(nitroIos).toContain("nitro-ios-testflight-v1-");
    expect(nitroIos).toContain("native-fingerprint.ts ios");
    expect(nitroIos).toContain("ios-release-identity.ts");
    expect(nitroIos).toContain("WORKFLOW_HASH: ${{ hashFiles('.github/workflows/release.yml') }}");
    expect(nitroIos).toContain("      - name: Prepare native iOS project\n");
    for (const stepName of [
      "Prepare native iOS project",
      "Identify the release",
      "Archive iOS app",
    ]) {
      const block = stepBlock(nitroIos, stepName);
      for (const [name, output] of [
        ["MOBILE_RELAY_URL", "relay_url"],
        ["EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "clerk_publishable_key"],
        ["EXPO_PUBLIC_CLERK_JWT_TEMPLATE", "clerk_jwt_template"],
      ]) {
        expect(block).toContain(`${name}: \${{ needs.preflight.outputs.${output} }}`);
      }
      expect(block).not.toContain("secrets.");
    }

    expect(mobileIos).toContain("      group: mobile-ios-testflight\n");
    expect(mobileIos).toContain(
      "    env:\n      NODE_OPTIONS: --max-old-space-size=8192\n    steps:\n",
    );
    expect(mobileIos).toContain("          ASC_BUNDLE_ID: dev.shuv.shuv2code.nightly\n");
    expect(mobileIos).toContain("          PBXPROJ_PATH: ${{ steps.prebuild.outputs.pbxproj }}\n");
    expect(mobileIos).toContain("mobile-ios-testflight-v1-");
    expect(mobileIos).toContain(
      "SOURCE_HASH: ${{ hashFiles('apps/mobile/**', 'apps/watch/**', 'assets/**', 'packages/**', 'patches/**', 'pnpm-lock.yaml', 'scripts/lib/mobile-release-identity.ts', 'scripts/lib/public-config.ts', 'scripts/lib/brand-assets.ts') }}",
    );
    expect(mobileIos).toContain("WORKFLOW_HASH: ${{ hashFiles('.github/workflows/release.yml') }}");
    const identifyStep = stepBlock(mobileIos, "Identify the release");
    for (const [name, output] of [
      ["MOBILE_RELAY_URL", "relay_url"],
      ["EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "clerk_publishable_key"],
      ["EXPO_PUBLIC_CLERK_JWT_TEMPLATE", "clerk_jwt_template"],
    ]) {
      expect(identifyStep).toContain(`${name}: \${{ needs.preflight.outputs.${output} }}`);
    }
    expect(identifyStep).toContain("connect_hash=");
    expect(identifyStep).toContain("shasum -a 256");
    expect(identifyStep).toContain(
      'identity="${SOURCE_HASH}-${connect_hash::16}-${WORKFLOW_HASH::16}"',
    );
    expect(mobileIos).toContain("expo prebuild --platform ios --clean --no-install");
    expect(mobileIos).toContain("      - name: Install CocoaPods dependencies\n");
    expect(mobileIos).toContain("          pod install\n");
    expect(mobileIos).not.toContain("MOBILE_AUTH_DOMAIN");
    expect(mobileIos).not.toContain("MOBILE_RELEASE_INTENT");
    const prebuildStep = stepBlock(mobileIos, "Prebuild iOS project");
    expect(prebuildStep).toContain("projects=(ios/*.xcodeproj)");
    expect(prebuildStep).toContain('scheme="$(basename "${projects[0]}" .xcodeproj)"');
    expect(prebuildStep).not.toContain("ios/*.xcworkspace");
    expect(prebuildStep).not.toContain("workspace=apps/mobile/");
    const podsStep = stepBlock(mobileIos, "Install CocoaPods dependencies");
    expect(podsStep).toContain("        id: pods\n");
    expect(podsStep).toContain('workspace="${SCHEME}.xcworkspace"');
    expect(podsStep).toContain('echo "workspace=apps/mobile/ios/$workspace" >> "$GITHUB_OUTPUT"');
    expect(podsStep).not.toContain("secrets.");
    const archiveMobile = stepBlock(mobileIos, "Archive iOS app");
    expect(archiveMobile).toContain('-workspace "${{ steps.pods.outputs.workspace }}"');
    expect(archiveMobile).toContain('-xcconfig "$RUNNER_TEMP/adhoc-signing.xcconfig"');
    expect(archiveMobile).toContain("CODE_SIGN_IDENTITY[sdk=iphoneos*] = -");
    expect(archiveMobile).toContain("CODE_SIGN_IDENTITY[sdk=watchos*] = -");
    expect(archiveMobile).not.toContain("CODE_SIGN_IDENTITY[sdk=iphoneos*]=-");
    expect(archiveMobile).not.toContain("CODE_SIGN_IDENTITY[sdk=watchos*]=-");
    const stampStep = stepBlock(mobileIos, "Stamp CFBundleVersion");
    expect(stampStep).toContain("/usr/libexec/PlistBuddy");
    expect(stampStep).toContain("apps/mobile/ios/${scheme}/Info.plist");
    expect(stampStep).toContain("apps/mobile/ios/ExpoWidgetsTarget/Info.plist");
    expect(stampStep).toContain("CFBundleVersion");
    expect(stampStep).toContain("NEXT_BUILD");
    const verifyArchive = stepBlock(mobileIos, "Verify archived build numbers");
    expect(verifyArchive).toContain("Products/Applications");
    expect(verifyArchive).toContain("Info.plist");
    expect(verifyArchive).toContain("CFBundleVersion");
    expect(verifyArchive).toContain("NEXT_BUILD");
    expect(verifyArchive).toContain("*.appex");
    expect(mobileIos.indexOf("- name: Stamp CFBundleVersion")).toBeLessThan(
      mobileIos.indexOf("- name: Archive iOS app"),
    );
    expect(mobileIos.indexOf("- name: Archive iOS app")).toBeLessThan(
      mobileIos.indexOf("- name: Verify archived build numbers"),
    );
    for (const stepName of [
      "Prebuild iOS project",
      "Install CocoaPods dependencies",
      "Archive iOS app",
    ]) {
      const block = stepBlock(mobileIos, stepName);
      expect(block).toContain("APP_VARIANT: preview");
      expect(block).toContain("MOBILE_RELEASE_PLATFORM: ios");
      for (const [name, output] of [
        ["MOBILE_RELAY_URL", "relay_url"],
        ["EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "clerk_publishable_key"],
        ["EXPO_PUBLIC_CLERK_JWT_TEMPLATE", "clerk_jwt_template"],
      ]) {
        expect(block).toContain(`${name}: \${{ needs.preflight.outputs.${output} }}`);
      }
      expect(block).toContain(
        "APPLE_TEAM_ID: ${{ needs.preflight.outputs.apple_team_id || vars.APPLE_TEAM_ID }}",
      );
      expect(block).toContain('MOBILE_PUSH_ENABLED: "1"');
      // Without this the app ships with Live Activity Updates locked off in Settings.
      expect(block).toContain('MOBILE_WIDGET_PUSH_ENABLED: "1"');
      expect(block).toContain('MOBILE_AUTH_ENABLED: "1"');
      expect(block).toContain("MOBILE_IOS_APS_ENVIRONMENT: production");
      expect(block).not.toContain("secrets.");
    }

    // Missing App Store Connect credentials warn and skip instead of failing.
    for (const [label, job] of [
      ["nitro", nitroIos],
      ["mobile", mobileIos],
    ] as const) {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `ios-testflight-${label}-`));
      try {
        const output = NodePath.join(root, "github-output");
        const run = (env: Record<string, string>) => {
          NodeFS.writeFileSync(output, "");
          return runStep(job, "Check for App Store Connect credentials", root, root, {
            GITHUB_OUTPUT: output,
            ...env,
          });
        };
        const missing = run({
          APPLE_API_KEY: "",
          APPLE_API_KEY_ID: "",
          APPLE_API_ISSUER: "",
        });
        expect(missing.status, missing.stderr).toBe(0);
        expect(missing.stdout).toContain("::warning::");
        expect(NodeFS.readFileSync(output, "utf8")).toBe("present=false\n");
        const partial = run({
          APPLE_API_KEY: "key",
          APPLE_API_KEY_ID: "",
          APPLE_API_ISSUER: "issuer",
        });
        expect(partial.status, partial.stderr).toBe(0);
        expect(partial.stdout).toContain("APPLE_API_KEY_ID");
        expect(NodeFS.readFileSync(output, "utf8")).toBe("present=false\n");
        const present = run({
          APPLE_API_KEY: "key",
          APPLE_API_KEY_ID: "1234567890",
          APPLE_API_ISSUER: "issuer",
        });
        expect(present.status, present.stderr).toBe(0);
        expect(NodeFS.readFileSync(output, "utf8")).toBe("present=true\n");

        NodeFS.writeFileSync(NodePath.join(root, "ExportOptions.plist"), "plist");
        if (label === "mobile") {
          NodeFS.writeFileSync(NodePath.join(root, "adhoc-signing.xcconfig"), "xcconfig");
        }
        NodeFS.writeFileSync(NodePath.join(root, "AuthKey_TEST.p8"), "secret");
        NodeFS.writeFileSync(NodePath.join(root, "ios-export.keychain-db"), "keychain");
        NodeFS.writeFileSync(NodePath.join(root, "keep.txt"), "keep");
        const cleanup = runStep(job, "Clean up App Store Connect credentials", root, root, {
          RUNNER_TEMP: root,
        });
        expect(cleanup.status, cleanup.stderr).toBe(0);
        expect(NodeFS.existsSync(NodePath.join(root, "ExportOptions.plist"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(root, "adhoc-signing.xcconfig"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(root, "ios-export.keychain-db"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(root, "AuthKey_TEST.p8"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(root, "keep.txt"))).toBe(true);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }
  });
  it("leaves preview signing outside the release environment and supplies the packager's existing config names", () => {
    expect(desktop).not.toContain("environment: fork-release");
    for (const name of [
      "CLERK_PUBLISHABLE_KEY",
      "CLERK_JWT_TEMPLATE",
      "CLERK_CLI_OAUTH_CLIENT_ID",
      "CLERK_PASSKEY_RP_DOMAINS",
      "RELAY_URL",
      "CLOUD_MINT_PUBLIC_KEY",
      "HOSTED_APP_URL",
    ])
      expect(desktop).toContain(`T3CODE_${name}:`);
    expect(desktop).not.toContain("S2CODE_CLERK_");
  });

  it("wires public Connect variables to build_bundle and every desktop caller without entering production", () => {
    expect(workflow).not.toMatch(/environment:\s*(?:\n\s*name:\s*)?production/);
    expect(workflow).not.toContain("CLERK_SECRET_KEY");
    const preflightSection = workflow.split("  preflight:\n")[1]!.split("\n  build_bundle:")[0]!;
    const buildBundleSection = workflow.split("  build_bundle:\n")[1]!.split("\n  desktop:")[0]!;
    for (const name of [
      "T3CODE_RELAY_URL",
      "T3CODE_CLOUD_MINT_PUBLIC_KEY",
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      "T3CODE_CLERK_JWT_TEMPLATE",
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      "T3CODE_HOSTED_APP_URL",
    ]) {
      expect(preflightSection).toContain(`${name}: \${{ vars.${name} }}`);
      expect(buildBundleSection).toContain(`${name}:`);
    }
    const callerBlocks = [
      workflow.split("  desktop:\n")[1]!.split("\n  desktop_win_x64:")[0]!,
      workflow.split("  desktop_win_x64:\n")[1]!.split("\n  desktop_mac_arm64:")[0]!,
      workflow.split("  desktop_mac_arm64:\n")[1]!.split("\n  mac_arm64_queue_watch:")[0]!,
      workflow.split("  desktop_mac_arm64_queue_fallback:\n")[1]!.split("\n  mac_arm64_ready:")[0]!,
    ];
    for (const caller of callerBlocks) {
      for (const input of [
        "relay_url",
        "cloud_mint_public_key",
        "clerk_publishable_key",
        "clerk_jwt_template",
        "clerk_cli_oauth_client_id",
        "hosted_app_url",
      ]) {
        expect(caller).toContain(`${input}: \${{ needs.preflight.outputs.${input} }}`);
      }
    }
    const encryptedWindows = NodeFS.readFileSync(
      new URL("../.github/workflows/encrypted-windows-build.yml", import.meta.url),
      "utf8",
    );
    for (const name of [
      "T3CODE_RELAY_URL",
      "T3CODE_CLOUD_MINT_PUBLIC_KEY",
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      "T3CODE_CLERK_JWT_TEMPLATE",
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      "T3CODE_HOSTED_APP_URL",
    ]) {
      expect(encryptedWindows).toContain(`${name}: \${{ vars.${name} }}`);
    }
  });

  it("stages the hidden Vite manifest before uploading js-bundle and restores it in desktop builds", () => {
    const buildBundleSection = workflow.split("  build_bundle:\n")[1]!.split("\n  desktop:")[0]!;
    const stageIndex = buildBundleSection.indexOf("- name: Stage web asset manifest\n");
    const uploadIndex = buildBundleSection.indexOf("name: js-bundle\n");
    expect(stageIndex).toBeGreaterThan(-1);
    expect(uploadIndex).toBeGreaterThan(stageIndex);

    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-vite-manifest-"));
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      const clientDir = NodePath.join(root, "apps/server/dist/client");
      const hiddenDir = NodePath.join(clientDir, ".vite");
      NodeFS.mkdirSync(hiddenDir, { recursive: true });
      const manifestContent = '{"index.html":{"file":"assets/index.js"}}\n';
      NodeFS.writeFileSync(NodePath.join(hiddenDir, "manifest.json"), manifestContent);

      const stage = runStep(buildBundleSection, "Stage web asset manifest", root, bin, {});
      expect(stage.status, stage.stderr).toBe(0);
      expect(
        NodeFS.readFileSync(NodePath.join(clientDir, "vite-manifest.release.json"), "utf8"),
      ).toBe(manifestContent);

      // Simulate actions/upload-artifact skipping hidden dotfiles when archiving apps/server/dist.
      NodeFS.rmSync(hiddenDir, { recursive: true, force: true });

      const restore = runStep(desktop, "Restore web asset manifest", root, bin, {});
      expect(restore.status, restore.stderr).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(hiddenDir, "manifest.json"), "utf8")).toBe(
        manifestContent,
      );
      expect(NodeFS.existsSync(NodePath.join(clientDir, "vite-manifest.release.json"))).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});

const hasPwsh =
  NodeChildProcess.spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"])
    .status === 0;
it.skipIf(!hasPwsh).each([
  { subject: "CN=Fork Publisher, O=Fixture", expected: "Fork Publisher", valid: true },
  {
    subject: "CN=Fork Publisher, O=Fixture",
    expected: "CN=Fork Publisher, O=Fixture",
    valid: true,
  },
  { subject: "CN=Other Fork Publisher Labs, O=Fixture", expected: "Fork Publisher", valid: false },
])(
  "requires exact certificate subject or common-name equality ($subject -> $expected)",
  ({ subject, expected, valid }) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-publisher-cert-"));
    try {
      NodeFS.mkdirSync(NodePath.join(root, "release-publish"));
      NodeFS.writeFileSync(NodePath.join(root, "release-publish/fixture.exe"), "not an executable");
      const step = desktop
        .split("      - name: Verify Windows installer signatures\n")[1]!
        .split("\n      - name:")[0]!;
      const code = step.split("        run: |\n")[1]!.replace(/^          /gm, "");
      const script = NodePath.join(root, "verify.ps1");
      // Real certificate DN/CN parsing; Authenticode status is deliberately a fixture.
      NodeFS.writeFileSync(
        script,
        `$rsa=[System.Security.Cryptography.RSA]::Create(2048)\n$request=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new($env:FIXTURE_SUBJECT,$rsa,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)\n$global:fixtureCertificate=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1),[DateTimeOffset]::UtcNow.AddDays(1))\nfunction Get-AuthenticodeSignature { [PSCustomObject]@{Status='Valid';SignerCertificate=$global:fixtureCertificate} }\n${code}`,
      );
      const result = NodeChildProcess.spawnSync(
        "pwsh",
        ["-NoProfile", "-NonInteractive", "-File", script],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, FIXTURE_SUBJECT: subject, EXPECTED_PUBLISHER: expected },
        },
      );
      expect(result.status === 0, result.stderr).toBe(valid);
      if (!valid) expect(result.stderr).toContain("publisher mismatch");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

const hasSevenZip = NodeChildProcess.spawnSync("7z", ["i"]).status === 0;
// The fixture stands in for an NSIS installer: 7-Zip reads both the same way.
it.skipIf(!hasPwsh || !hasSevenZip).each([true, false])(
  "requires the WSL runtime inside the Windows installer's app payload (present: %s)",
  (present) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-wsl-payload-"));
    try {
      const sevenZip = (cwd: string, ...args: string[]) =>
        NodeChildProcess.execFileSync("7z", args, { cwd, stdio: "ignore" });
      const app = NodePath.join(root, "app");
      NodeFS.mkdirSync(NodePath.join(app, "resources"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(app, "resources", present ? "wsl-runtime.tar.gz" : "other.tar.gz"),
        "runtime",
      );
      const outer = NodePath.join(root, "outer");
      NodeFS.mkdirSync(NodePath.join(outer, "$PLUGINSDIR"), { recursive: true });
      sevenZip(app, "a", NodePath.join(outer, "$PLUGINSDIR", "app-64.7z"), "resources");
      NodeFS.mkdirSync(NodePath.join(root, "release-publish"));
      sevenZip(
        outer,
        "a",
        "-t7z",
        NodePath.join(root, "release-publish", "S2Code-x64.exe"),
        "$PLUGINSDIR",
      );
      const step = desktop
        .split("      - name: Require the WSL runtime in the Windows installer\n")[1]!
        .split("\n      - name:")[0]!;
      const script = NodePath.join(root, "check.ps1");
      NodeFS.writeFileSync(script, step.split("        run: |\n")[1]!.replace(/^ {10}/gm, ""));
      const temp = NodePath.join(root, "temp");
      NodeFS.mkdirSync(temp);
      const result = NodeChildProcess.spawnSync(
        "pwsh",
        ["-NoProfile", "-NonInteractive", "-File", script],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, RUNNER_TEMP: temp, APP_PAYLOAD: "app-64.7z" },
        },
      );
      expect(result.status === 0, result.stderr).toBe(present);
      if (!present) expect(result.stderr).toContain("has no resources/wsl-runtime.tar.gz");
      // Only the nested payload came out, and nothing from inside it.
      expect(NodeFS.readdirSync(temp)).toEqual(present ? [] : ["installer-payload"]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);
