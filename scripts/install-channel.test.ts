// oxlint-disable effecttsgo/node-builtin-import -- Real installer fixtures use disposable homes and local archives.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import { expect, it } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { installerTestEnv } from "./lib/installer-test-env.ts";
const platform = HostProcess.Platform.defaultValue();
const arch = HostProcess.Architecture.defaultValue();

it.skipIf(platform === "win32" || (platform === "darwin" && arch !== "arm64"))(
  "installs channel caches and commands side by side without altering existing stable data",
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "channel-installer-"));
    const server = NodeHttp.createServer((request, response) => {
      try {
        response.end(NodeFS.readFileSync(NodePath.join(root, "mirror", request.url ?? "")));
      } catch {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    try {
      const home = NodePath.join(root, "user");
      const shared = NodePath.join(home, ".shuv2code-v2", "userdata");
      NodeFS.mkdirSync(shared, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(shared, "statev2.sqlite"), "original-state");
      NodeFS.writeFileSync(
        NodePath.join(home, ".shuv2code-v2", ".product-identity"),
        "shuv2code\n",
      );
      const inheritedHome = NodePath.join(root, "inherited-home");
      NodeFS.mkdirSync(inheritedHome);
      NodeFS.writeFileSync(NodePath.join(inheritedHome, ".product-identity"), "shuv2code\n");
      NodeFS.writeFileSync(NodePath.join(inheritedHome, "sentinel"), "untouched");
      for (const channel of ["stable", "nightly", "preview"]) {
        const suffix = channel === "stable" ? "" : `-${channel}`;
        const channelHome = NodePath.join(home, `.shuv2code-v2${suffix}`);
        if (channel !== "stable") {
          NodeFS.mkdirSync(NodePath.join(channelHome, "userdata"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(channelHome, ".product-identity"), "shuv2code\n");
          NodeFS.writeFileSync(
            NodePath.join(channelHome, "userdata", "statev2.sqlite"),
            "existing-channel-state",
          );
        }
        const version = `1.2.3${channel === "stable" ? "" : `-${channel}.20261014.1`}`;
        // Stable emulates a pre-rename release; the other channels exercise the preferred name.
        const stem = `${channel === "stable" ? "t3" : "s2code"}-${version}-${platform}-${arch}`;
        const source = NodePath.join(root, stem);
        const release = NodePath.join(root, "mirror", `v${version}`);
        NodeFS.mkdirSync(source);
        NodeFS.mkdirSync(release, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(source, "t3"), `#!/bin/sh\necho '${version}'\n`, {
          mode: 0o755,
        });
        const archive = NodePath.join(release, `${stem}.tar.gz`);
        NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", root, stem], {
          env: installerTestEnv(root),
        });
        const hash = NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(archive))
          .digest("hex");
        NodeFS.writeFileSync(NodePath.join(release, "SHA256SUMS"), `${hash}  ${stem}.tar.gz\n`);
        const env = installerTestEnv(root, {
          T3CODE_HOME: NodePath.join(root, ".t3"),
          S2CODE_HOME: "",
          SHUV2CODE_HOME: "",
          S2CODE_CHANNEL: channel,
          S2CODE_VERSION: version,
          S2CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
          S2CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
        });
        const child = NodeChildProcess.spawn(
          "sh",
          [NodePath.join(import.meta.dirname, "install.sh")],
          { env },
        );
        let output = "";
        child.stdout.on("data", (data) => {
          output += String(data);
        });
        child.stderr.on("data", (data) => {
          output += String(data);
        });
        const code = await new Promise<number | null>((resolve, reject) => {
          child.on("close", resolve);
          child.on("error", reject);
        });
        expect(code, output).toBe(0);
        expect(
          NodeFS.readFileSync(NodePath.join(channelHome, ".product-identity"), "utf8").trim(),
        ).toBe("shuv2code");
        expect(
          NodeFS.readFileSync(
            NodePath.join(channelHome, "runtime", "versions", version, ".install-product"),
            "utf8",
          ).trim(),
        ).toBe("shuv2code");
        if (channel !== "stable")
          expect(
            NodeFS.readFileSync(NodePath.join(channelHome, "userdata", "statev2.sqlite"), "utf8"),
          ).toBe("existing-channel-state");
        expect(
          NodeFS.readFileSync(
            NodePath.join(
              home,
              `.shuv2code-v2${suffix}`,
              "runtime",
              "versions",
              version,
              ".install-complete",
            ),
            "utf8",
          ).trim(),
        ).toBe(version);
        expect(
          NodeChildProcess.execFileSync(
            NodePath.join(root, "bin", `s2code${suffix}`),
            ["--version"],
            {
              encoding: "utf8",
              env: installerTestEnv(root, {
                S2CODE_HOME: inheritedHome,
                SHUV2CODE_HOME: inheritedHome,
                SHUV2CODE_INSTALL_BIN_DIR: inheritedHome,
              }),
            },
          ).trim(),
        ).toBe(version);
      }
      expect(NodeFS.readFileSync(NodePath.join(shared, "statev2.sqlite"), "utf8")).toBe(
        "original-state",
      );
      expect(NodeFS.readdirSync(inheritedHome).sort()).toEqual([".product-identity", "sentinel"]);
      expect(NodeFS.readFileSync(NodePath.join(inheritedHome, "sentinel"), "utf8")).toBe(
        "untouched",
      );
      expect(NodeFS.readdirSync(NodePath.join(root, "bin")).sort()).toEqual([
        "s2code",
        "s2code-nightly",
        "s2code-preview",
        "shuv2code",
        "shuv2code-nightly",
        "shuv2code-preview",
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(platform === "win32")(
  "refuses Intel Macs with a clear message and installs nothing",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "intel-installer-"));
    try {
      const tools = NodePath.join(root, "tools");
      NodeFS.mkdirSync(tools);
      NodeFS.writeFileSync(
        NodePath.join(tools, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Darwin;; *) echo x86_64;; esac\n',
        { mode: 0o755 },
      );
      for (const command of ["sh", "sed", "tr", "mkdir"]) {
        const executable = NodeChildProcess.execFileSync(
          "sh",
          ["-c", 'command -v "$1"', "sh", command],
          {
            encoding: "utf8",
            env: installerTestEnv(root),
          },
        ).trim();
        NodeFS.symlinkSync(executable, NodePath.join(tools, command));
      }
      const result = NodeChildProcess.spawnSync(
        "sh",
        [NodePath.resolve(import.meta.dirname, "install.sh")],
        {
          encoding: "utf8",
          env: installerTestEnv(root, {
            PATH: tools,
            S2CODE_HOME: NodePath.join(root, "home"),
            S2CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
          }),
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("no longer built for Intel Macs");
      expect(NodeFS.readdirSync(root)).toEqual(["tools"]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);
