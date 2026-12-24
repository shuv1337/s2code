import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  awaitCliNotarization,
  bundleLinuxLibatomic,
  signMacArchiveContents,
  signWindowsArchiveContents,
  macCodesignArgs,
} from "./build-cli-archive.ts";

import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const signedEnv = {
  T3CODE_CLI_MAC_SIGN_IDENTITY: "Developer ID Application: Test (TEAM)",
  APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
  APPLE_API_KEY_ID: "TEST",
  APPLE_API_ISSUER: "issuer",
};

type CommandReply = { readonly exitCode: number; readonly stdout?: string };

function stubCommands(
  replyFor: (argv: ReadonlyArray<string>) => CommandReply | PlatformError.PlatformError,
) {
  const calls: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const argv = ChildProcess.isStandardCommand(command)
      ? [command.command, ...command.args.map(String)]
      : [];
    calls.push(argv);
    const reply = replyFor(argv);
    if (reply instanceof PlatformError.PlatformError) return Effect.fail(reply);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(reply.exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: reply.stdout ? Stream.make(new TextEncoder().encode(reply.stdout)) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { calls, spawner };
}

const stubSpawner = (notary: (subcommand: string) => CommandReply) =>
  stubCommands((argv) => (argv[1] === "notarytool" ? notary(argv[2] ?? "") : { exitCode: 0 }));

const withStubs = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  stub: ReturnType<typeof stubCommands>,
  env: Record<string, string> = signedEnv,
) =>
  effect.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub.spawner),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const makeContent = Effect.fn("test.makeContent")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-notary-" });
  const contentDir = path.join(root, "content");
  yield* fs.makeDirectory(contentDir);
  const executablePath = path.join(contentDir, "t3");
  yield* fs.writeFileString(executablePath, "t3");
  return { root, contentDir, executablePath, submissionFile: path.join(root, "submission") };
});

const notarySubcommands = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((argv) => argv[1] === "notarytool").map((argv) => argv.slice(2));

it.layer(NodeServices.layer)("Linux CLI archive libatomic", (it) => {
  const stage = Effect.fn("test.stageLibatomic")(function* (input: {
    osRelease: string;
    dpkgOwner: CommandReply;
    dpkgVersion?: CommandReply;
    pacmanOwner?: CommandReply;
    patchelf?: CommandReply | PlatformError.PlatformError;
    env?: Record<string, string>;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { root, contentDir, executablePath } = yield* makeContent();
    const linuxSource = "/usr/lib/libatomic.so.1";
    const source = path.join(root, "libatomic.so.1");
    yield* fs.writeFileString(source, "libatomic binary");
    yield* fs.makeDirectory(path.join(root, "scripts/licenses"), { recursive: true });
    yield* fs.writeFileString(
      path.join(root, "scripts/licenses/libatomic.LICENSE"),
      "license text",
    );
    const stub = stubCommands(([program, flag, ...args]) => {
      switch (program) {
        case "ldd":
          return { exitCode: 0, stdout: `libatomic.so.1 => ${linuxSource} (0x123)` };
        case "dpkg-query":
          if (flag === "-S" && args[0] === linuxSource) return input.dpkgOwner;
          if (flag === "-W" && args.at(-1) === "libatomic1:amd64" && input.dpkgVersion)
            return input.dpkgVersion;
          break;
        case "pacman":
          if (flag === "-Qoq" && args.at(-1) === linuxSource && input.pacmanOwner)
            return input.pacmanOwner;
          if (flag === "-Q" && args.at(-1) === "libatomic")
            return { exitCode: 0, stdout: "libatomic 16.2.1-1\n" };
          break;
        case "patchelf":
          return input.patchelf ?? { exitCode: 0 };
      }
      return { exitCode: 1 };
    });
    const error = yield* withStubs(
      bundleLinuxLibatomic({ repoRoot: root, contentDir, executablePath }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          realPath: (file) =>
            file === linuxSource ? Effect.succeed(linuxSource) : fs.realPath(file),
          copyFile: (from, to) => fs.copyFile(from === linuxSource ? source : from, to),
          readFileString: (file, encoding) =>
            file === "/etc/os-release"
              ? Effect.succeed(input.osRelease)
              : fs.readFileString(file, encoding),
        }),
      ),
      stub,
      input.env ?? {},
    ).pipe(Effect.flip, Effect.option);
    const licensePath = path.join(contentDir, "lib/libatomic.so.1.LICENSE");
    return { error, license: yield* fs.readFileString(licensePath).pipe(Effect.option) };
  });

  it.effect("preserves the versioned Ubuntu package and Launchpad notice", () =>
    Effect.gen(function* () {
      const result = yield* stage({
        osRelease: "ID=ubuntu\n",
        dpkgOwner: { exitCode: 0, stdout: "libatomic1:amd64: /usr/lib/libatomic.so.1\n" },
        dpkgVersion: { exitCode: 0, stdout: "14.2.0-4ubuntu2 gcc-14 14.2.0-4ubuntu2" },
        env: { CI: "true" },
      });
      assert.isTrue(Option.isNone(result.error));
      assert.deepEqual(
        result.license,
        Option.some(
          "libatomic.so.1 is copied from the Ubuntu package libatomic1 14.2.0-4ubuntu2.\n" +
            "Source: https://launchpad.net/ubuntu/+source/gcc-14/14.2.0-4ubuntu2\n\nlicense text",
        ),
      );
    }),
  );

  it.effect("uses the versioned Debian source instead of Launchpad on Debian", () =>
    Effect.gen(function* () {
      const result = yield* stage({
        osRelease: 'ID="debian"\n',
        dpkgOwner: { exitCode: 0, stdout: "libatomic1:amd64: /usr/lib/libatomic.so.1\n" },
        dpkgVersion: { exitCode: 0, stdout: "12.2.0-14+deb12u1 gcc-12 12.2.0-14+deb12u1" },
      });
      assert.isTrue(Option.isNone(result.error));
      assert.deepEqual(
        result.license,
        Option.some(
          "libatomic.so.1 is copied from the Debian package libatomic1 12.2.0-14+deb12u1.\n" +
            "Source: https://sources.debian.org/src/gcc-12/12.2.0-14+deb12u1/\n\nlicense text",
        ),
      );
    }),
  );

  it.effect("includes the owning Arch package and GCC source alongside the vendored license", () =>
    Effect.gen(function* () {
      const result = yield* stage({
        osRelease: "ID=omarchy\nID_LIKE=arch\n",
        dpkgOwner: { exitCode: 1 },
        pacmanOwner: { exitCode: 0, stdout: "libatomic\n" },
      });
      assert.isTrue(Option.isNone(result.error));
      const text = Option.getOrThrow(result.license);
      assert.include(text, "libatomic 16.2.1-1");
      assert.include(text, "https://gcc.gnu.org/git/");
      assert.isTrue(text.endsWith("\n\nlicense text"));
      assert.notInclude(text, "Launchpad");
    }),
  );

  it.effect(
    "allows unknown ownership locally but requires dpkg provenance on Ubuntu and in CI",
    () =>
      Effect.gen(function* () {
        const dpkgOwner = { exitCode: 1 };
        const local = yield* stage({ osRelease: "ID=unknown\n", dpkgOwner });
        assert.isTrue(Option.isNone(local.error));
        assert.include(
          Option.getOrThrow(local.license),
          "Package ownership could not be determined.",
        );

        for (const host of [
          { osRelease: 'ID=ubuntu\nID_LIKE="debian"\n' },
          { osRelease: "ID=debian\n" },
          { osRelease: "ID=unknown\n", env: { CI: "true" } },
        ]) {
          const result = yield* stage({ ...host, dpkgOwner });
          assert.strictEqual(Option.getOrThrow(result.error)._tag, "CliArchiveInputMissingError");
          assert.isTrue(Option.isNone(result.license));
        }

        const missingVersion = yield* stage({
          osRelease: "ID=ubuntu\n",
          dpkgOwner: { exitCode: 0, stdout: "libatomic1:amd64: /usr/lib/libatomic.so.1\n" },
          dpkgVersion: { exitCode: 1, stdout: "14.2.0-4ubuntu2 gcc-14 14.2.0-4ubuntu2" },
        });
        assert.strictEqual(
          Option.getOrThrow(missingVersion.error)._tag,
          "CliArchiveInputMissingError",
        );
      }),
  );

  it.effect("fails staging when patchelf is missing or cannot patch the executable", () =>
    Effect.gen(function* () {
      const host = { osRelease: "ID=omarchy\n", dpkgOwner: { exitCode: 1 } };
      const missing = yield* stage({
        ...host,
        patchelf: PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: "patchelf",
        }),
      });
      const missingError = Option.getOrThrow(missing.error);
      assert.strictEqual(missingError._tag, "CliArchiveInputMissingError");
      assert.include(missingError.message, "Install patchelf on the build host");

      const failed = yield* stage({ ...host, patchelf: { exitCode: 1 } });
      const patchError = Option.getOrThrow(failed.error);
      assert.strictEqual(patchError._tag, "CliArchiveCommandFailedError");
      assert.include(patchError.message, "patchelf --set-rpath exited with code 1");
    }),
  );
});

it.layer(NodeServices.layer)("build-cli-archive notarization", (it) => {
  it.effect("records a deferred submission without waiting, then gates on Accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Apple documents id and path for an unwaited submit; a pending status must not fail it.
      for (const submitted of [
        '{"id":"new-id","message":"Successfully uploaded file","path":"t3.zip"}',
        '{"id":"new-id","status":"In Progress"}',
      ]) {
        const content = yield* makeContent();
        yield* fs.writeFileString(content.submissionFile, "stale-id");
        const stub = stubSpawner((subcommand) =>
          subcommand === "submit"
            ? { exitCode: 0, stdout: submitted }
            : { exitCode: 0, stdout: '{"id":"new-id","status":"Accepted"}' },
        );

        yield* withStubs(
          signMacArchiveContents({
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: content.executablePath,
            notarySubmissionFile: Option.some(content.submissionFile),
          }),
          stub,
        );
        assert.equal(yield* fs.readFileString(content.submissionFile), "new-id");
        const [submit] = notarySubcommands(stub.calls);
        assert.equal(submit?.[0], "submit");
        assert.isFalse(submit?.includes("--wait"));

        yield* withStubs(awaitCliNotarization(content.submissionFile), stub);
        assert.deepEqual(notarySubcommands(stub.calls)[1]?.slice(0, 2), ["wait", "new-id"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails the gate unless Apple accepted the submission", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly wait: CommandReply;
        readonly submitted?: boolean;
        readonly env?: Record<string, string>;
        readonly error: string | undefined;
        readonly fetchesLog?: boolean;
      }> = [
        {
          name: "invalid",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "rejected with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Rejected"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "still in progress",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "still in progress with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "notarytool failed",
          wait: { exitCode: 69 },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "no status",
          wait: { exitCode: 0, stdout: '{"id":"sub"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "accepted with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Accepted"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "submission missing",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          submitted: false,
          error: "CliArchiveInputMissingError",
        },
        {
          name: "submission without credentials",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          env: { T3CODE_CLI_MAC_SIGN_IDENTITY: signedEnv.T3CODE_CLI_MAC_SIGN_IDENTITY },
          error: "CliArchiveInputMissingError",
        },
        {
          name: "notarization not configured",
          wait: { exitCode: 0 },
          submitted: false,
          env: {},
          error: undefined,
        },
      ];
      for (const testCase of cases) {
        const content = yield* makeContent();
        if (testCase.submitted !== false) yield* fs.writeFileString(content.submissionFile, "sub");
        const stub = stubSpawner(() => testCase.wait);
        const exit = yield* withStubs(
          awaitCliNotarization(content.submissionFile),
          stub,
          testCase.env,
        ).pipe(Effect.flip, Effect.option);
        assert.equal(Option.getOrUndefined(exit)?._tag, testCase.error, testCase.name);
        assert.equal(
          notarySubcommands(stub.calls).some((argv) => argv[0] === "log"),
          testCase.fetchesLog ?? false,
          testCase.name,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails a standalone build whose waited submission is not Accepted", () =>
    Effect.gen(function* () {
      const content = yield* makeContent();
      const stub = stubSpawner(() => ({ exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' }));
      const error = yield* withStubs(
        signMacArchiveContents({
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile: Option.none(),
        }),
        stub,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "CliArchiveNotarizationRejectedError");
      assert.isTrue(notarySubcommands(stub.calls)[0]?.includes("--wait"));
    }).pipe(Effect.scoped),
  );
});

import { describe, expect } from "vite-plus/test";

describe("macCodesignArgs", () => {
  const identity = "Developer ID Application: Fixture (ABCDE12345)";
  const keychain = "/tmp/runner/t3-cli-signing.keychain-db";

  it("names the signing keychain for every Developer ID signature", () => {
    expect(
      macCodesignArgs({ identity, keychain, entitlements: undefined, target: "/stage/a.node" }),
    ).toEqual([
      "--force",
      "--sign",
      identity,
      "--keychain",
      keychain,
      "--options",
      "runtime",
      "--timestamp",
      "/stage/a.node",
    ]);
    expect(
      macCodesignArgs({ identity, keychain, entitlements: "/repo/cli.plist", target: "/stage/t3" }),
    ).toEqual([
      "--force",
      "--sign",
      identity,
      "--keychain",
      keychain,
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      "/repo/cli.plist",
      "/stage/t3",
    ]);
  });

  it("leaves the keychain to codesign's search list when none is configured", () => {
    expect(
      macCodesignArgs({ identity, keychain: undefined, entitlements: undefined, target: "/t3" }),
    ).not.toContain("--keychain");
    expect(
      macCodesignArgs({
        identity: "-",
        keychain: undefined,
        entitlements: undefined,
        target: "/t3",
      }),
    ).toEqual(["--force", "--sign", "-", "/t3"]);
  });
});

it.layer(NodeServices.layer)("Windows staged signing", (it) => {
  it.effect("signs every staged PE and leaves non-PE native dependencies untouched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const content = yield* makeContent();
      const pe = Buffer.alloc(512);
      pe.writeUInt16LE(0x5a4d, 0);
      pe.writeUInt32LE(128, 0x3c);
      pe.writeUInt32LE(0x4550, 128);
      pe.writeUInt16LE(0x20b, 152);
      for (const name of ["t3", "monitor.exe", "addon.node", "helper"]) {
        yield* fs.writeFile(path.join(content.contentDir, name), pe);
      }
      const playwrightBin = path.join(content.contentDir, "node_modules/playwright-core/bin");
      const script = path.join(playwrightBin, "install_media_pack.ps1");
      yield* fs.makeDirectory(playwrightBin, { recursive: true });
      yield* fs.writeFileString(script, "Write-Output OK\n");
      yield* fs.writeFileString(path.join(content.contentDir, "linux.node"), "ELF native fixture");
      const stub = stubSpawner(() => ({ exitCode: 0 }));
      yield* withStubs(
        signWindowsArchiveContents(content.contentDir, content.executablePath),
        stub,
        {
          AZURE_TRUSTED_SIGNING_ENDPOINT: "https://wus2.codesigning.azure.net/",
          AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "test",
          AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
        },
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      assert.include(stub.calls.map((call) => call.join(" ")).join("\n"), "install_media_pack.ps1");
      assert.equal(stub.calls.length, 5);
      assert.strictEqual(yield* fs.readFileString(script), "Write-Output OK\r\n");
      for (const call of stub.calls) {
        assert.equal(call[0], "pwsh");
        assert.include(call.join(" "), ".azure-sign-");
      }
      assert.equal(
        yield* fs.readFileString(path.join(content.contentDir, "linux.node")),
        "ELF native fixture",
      );
    }).pipe(Effect.scoped),
  );
  it.effect("keeps unsigned archive builds unsigned", () =>
    Effect.gen(function* () {
      const content = yield* makeContent();
      const stub = stubSpawner(() => ({ exitCode: 0 }));
      for (const env of [
        {},
        {
          AZURE_TRUSTED_SIGNING_ENDPOINT: "",
          AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "",
          AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "",
        },
      ]) {
        yield* withStubs(
          signWindowsArchiveContents(content.contentDir, content.executablePath),
          stub,
          env,
        );
      }
      assert.equal(stub.calls.length, 0);
    }).pipe(Effect.scoped),
  );
});
