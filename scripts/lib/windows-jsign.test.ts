import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { signWithJsign } from "./windows-jsign.ts";
import { prepareWindowsSigningCopy } from "./windows-signing-copy.ts";

const UNSIGNED = "MZ unsigned payload";
const TRANSIENT_CHAIN =
  "jsign: Unable to retrieve the certificate chain 'acct/profile'\nCaused by: java.io.IOException: InternalError - An internal error has occurred.\n";
const TRANSIENT_SIGN =
  "jsign: Couldn't sign t3.exe\nCaused by: java.security.GeneralSecurityException: java.io.IOException: InternalError - An internal error has occurred.\n";
const BAD_SECRET =
  "jsign: Unable to retrieve the certificate chain 'acct/profile'\nCaused by: java.io.IOException: AADSTS7000215: Invalid client secret provided.\n";

/** What the stub does with the file jsign was given: sign it, or write junk and fail. */
type Reply = { readonly exitCode: number; readonly stderr?: string; readonly write?: string };

/** Stands in for jsign. Records the bytes it received and applies each reply in turn. */
function stubJsign(replies: ReadonlyArray<Reply>, authReply?: { token: string; exitCode: number }) {
  const tokenRequests: Array<ReadonlyArray<string>> = [];
  const commands: Array<ChildProcess.Command> = [];
  const inputs: Array<{ readonly path: string; readonly content: string }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
      commands.push(command);
      if (ChildProcess.isStandardCommand(command) && command.command === "az") {
        tokenRequests.push(args);
        const code = ChildProcessSpawner.ExitCode(authReply?.exitCode ?? 0);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(code),
          exitStatus: Effect.succeed({ _tag: "Exited", code }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(authReply?.token ?? "fixture-token")),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }
      const target = args.at(-1)!;
      inputs.push({ path: target, content: yield* fs.readFileString(target) });
      const reply = replies[inputs.length - 1] ?? replies.at(-1)!;
      if (reply.write !== undefined) yield* fs.writeFileString(target, reply.write);
      return ChildProcessSpawner.makeHandle({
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
        stdout: Stream.empty,
        stderr: reply.stderr ? Stream.make(new TextEncoder().encode(reply.stderr)) : Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
  );
  return { inputs, spawner, tokenRequests, commands };
}

const signed = (content: string): Reply => ({ exitCode: 0, write: `${content}+signature` });

const runSign = Effect.fn("test.runSign")(function* (
  replies: ReadonlyArray<Reply>,
  authReply?: { token: string; exitCode: number },
  fixture = { name: "t3.exe", content: UNSIGNED },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jsign-" });
  const file = path.join(dir, fixture.name);
  yield* fs.writeFileString(file, fixture.content);
  const stub = stubJsign(replies, authReply);
  const sleeps: Array<number> = [];
  const clock = yield* Clock.Clock;
  const exit = yield* signWithJsign([file]).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub.spawner),
    // Records the backoff instead of waiting it out.
    Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) => Effect.sync(() => sleeps.push(Duration.toSeconds(duration))),
    }),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            AZURE_SIGNING_AUTH: authReply ? "oidc" : "client-secret",
            AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
            AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "acct",
            AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
          },
        }),
      ),
    ),
    Effect.exit,
  );
  return {
    ok: Exit.isSuccess(exit),
    error: Exit.isFailure(exit)
      ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      : undefined,
    sleeps,
    inputs: stub.inputs,
    tokenRequests: stub.tokenRequests,
    commands: stub.commands,
    // jsign only ever sees a disposable copy, never the file itself.
    signedInPlace: stub.inputs.some((input) => input.path === file),
    content: yield* fs.readFileString(file),
    // Only the original file is left: every attempt's copy is cleaned up.
    entries: yield* fs.readDirectory(dir),
  };
});

it.layer(NodeServices.layer)("signWithJsign", (it) => {
  it.effect("retries transient Azure errors on a fresh copy and keeps only the signed file", () =>
    Effect.gen(function* () {
      const result = yield* runSign([
        { exitCode: 1, stderr: TRANSIENT_CHAIN },
        // A partial write must not reach the next attempt or the original.
        { exitCode: 1, stderr: TRANSIENT_SIGN, write: "MZ half-written" },
        signed(UNSIGNED),
      ]);
      assert.isTrue(result.ok);
      assert.strictEqual(result.content, `${UNSIGNED}+signature`);
      assert.deepStrictEqual(
        result.inputs.map((input) => input.content),
        [UNSIGNED, UNSIGNED, UNSIGNED],
      );
      assert.isFalse(result.signedInPlace);
      assert.deepStrictEqual(result.sleeps, [5, 10]);
      assert.deepStrictEqual(result.entries, ["t3.exe"]);
    }),
  );

  it.effect("normalizes PowerShell line endings before jsign hashes the script", () =>
    Effect.gen(function* () {
      const result = yield* runSign([{ exitCode: 0 }], undefined, {
        name: "install_media_pack.ps1",
        content: "# Playwright setup\nWrite-Output OK\r\n",
      });
      assert.isTrue(result.ok);
      assert.strictEqual(result.content, "# Playwright setup\r\nWrite-Output OK\r\n");
    }),
  );

  it.effect("preserves CRLF and rejects invalid PowerShell encodings before signing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "install_media_pack.ps1");
      const copy = path.join(dir, "signing-copy.ps1");
      const crlf = "Write-Output OK\r\n";
      yield* fs.writeFileString(file, crlf);
      yield* prepareWindowsSigningCopy(file, copy);
      assert.strictEqual(yield* fs.readFileString(copy), crlf);

      for (const [bytes, reason] of [
        [Buffer.from("# café\n"), "non-ASCII PowerShell scripts require a UTF-8 or UTF-16 BOM"],
        [Buffer.from([0xfe, 0xff, 0x00]), "UTF-16 script has an odd byte length"],
      ] as const) {
        yield* fs.writeFile(file, bytes);
        const error = yield* prepareWindowsSigningCopy(file, copy).pipe(Effect.flip);
        assert.strictEqual(error.message, `Cannot sign ${file}: ${reason}.`);
        assert.deepStrictEqual(Buffer.from(yield* fs.readFile(copy)), bytes);
      }
    }),
  );

  it.effect("refreshes OIDC signing tokens on retries without putting the token in argv", () =>
    Effect.gen(function* () {
      const result = yield* runSign([{ exitCode: 1, stderr: TRANSIENT_CHAIN }, signed(UNSIGNED)], {
        token: "fixture-token",
        exitCode: 0,
      });
      assert.isTrue(result.ok);
      assert.strictEqual(result.tokenRequests.length, 2);
      for (const args of result.tokenRequests)
        assert.include(args, "https://codesigning.azure.net");
      for (const command of result.commands) {
        if (!ChildProcess.isStandardCommand(command)) continue;
        assert.notInclude(command.args, "fixture-token");
        if (command.command !== "az") {
          assert.include(command.args, "env:S2CODE_SIGNING_ACCESS_TOKEN");
          assert.strictEqual(command.options.env?.S2CODE_SIGNING_ACCESS_TOKEN, "fixture-token");
          assert.isTrue(command.options.extendEnv);
        }
      }
    }),
  );
  it.effect("never calls the signer after failed or empty OIDC authentication", () =>
    Effect.gen(function* () {
      for (const authReply of [
        { token: "", exitCode: 0 },
        { token: "not-a-valid-token", exitCode: 1 },
      ]) {
        const result = yield* runSign([signed(UNSIGNED)], authReply);
        assert.isFalse(result.ok);
        assert.strictEqual(result.inputs.length, 0);
        assert.strictEqual(result.content, UNSIGNED);
      }
    }),
  );
  it.effect("fails once without retrying on errors that are not transient", () =>
    Effect.gen(function* () {
      for (const reply of [
        { exitCode: 1, stderr: BAD_SECRET },
        { exitCode: 1, stderr: "jsign: Unsupported file: t3.exe\n", write: "MZ half-written" },
      ]) {
        const result = yield* runSign([reply, signed(UNSIGNED)]);
        assert.strictEqual(result.error?._tag, "JsignFailedError");
        assert.isFalse(result.error?._tag === "JsignFailedError" && result.error.transient);
        assert.strictEqual(result.inputs.length, 1);
        assert.deepStrictEqual(result.sleeps, []);
        assert.strictEqual(result.content, UNSIGNED);
        assert.deepStrictEqual(result.entries, ["t3.exe"]);
      }
    }),
  );
});
