import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  encodeAgentHomesManifest,
  resolveAgentHomeRoots,
  syncAgentHomesManifest,
  writeAgentHomesManifest,
} from "./AgentHomesManifest.ts";

const HOME = "/fixture/home";
const STATE_DIR = "/fixture/state";

const rootsOf = (
  instanceId: string,
  driver: string,
  instance: Omit<ProviderInstanceConfig, "driver"> = {},
) =>
  resolveAgentHomeRoots({
    stateDir: STATE_DIR,
    instanceId: ProviderInstanceId.make(instanceId),
    instance: { ...instance, driver: ProviderDriverKind.make(driver) },
  });

const variable = (name: string, value: string) => ({ name, value, sensitive: false });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))("AgentHomesManifest", (it) => {
  it.effect("writes sorted instances with sorted, distinct, absolute roots", () =>
    Effect.gen(function* () {
      const contents = yield* encodeAgentHomesManifest([
        { instanceId: "pi", driver: "pi", roots: ["/fixture/pi/sessions"] },
        { instanceId: "cursor", driver: "cursor", roots: [] },
        {
          instanceId: "codex_second",
          driver: "codex",
          roots: ["/fixture/shadow", "relative/home", "/fixture/codex", "/fixture/shadow"],
        },
        { instanceId: "claudeAgent", driver: "claudeAgent", roots: ["/fixture/claude/projects"] },
      ]);
      assert.strictEqual(
        contents,
        '{"schema":"s2code-agent-homes.v1","instances":[' +
          '{"instanceId":"claudeAgent","driver":"claudeAgent","roots":["/fixture/claude/projects"]},' +
          '{"instanceId":"codex_second","driver":"codex","roots":["/fixture/codex","/fixture/shadow"]},' +
          '{"instanceId":"cursor","driver":"cursor","roots":[]},' +
          '{"instanceId":"pi","driver":"pi","roots":["/fixture/pi/sessions"]}]}\n',
      );
    }),
  );

  it.effect("resolves each driver's roots the way the driver resolves its home", () =>
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const profile = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode("antigravity_work"),
      );

      assert.deepStrictEqual(yield* rootsOf("claudeAgent", "claudeAgent"), [
        "/fixture/env-claude/projects",
      ]);
      assert.deepStrictEqual(
        yield* rootsOf("claudeAgent_work", "claudeAgent", {
          config: { homePath: "~/claude-work" },
        }),
        [`${HOME}/claude-work/projects`],
      );

      assert.deepStrictEqual(yield* rootsOf("codex", "codex"), [`${HOME}/.codex`]);
      assert.deepStrictEqual(
        yield* rootsOf("codex_env", "codex", {
          environment: [variable("CODEX_HOME", "/fixture/codex-env")],
        }),
        ["/fixture/codex-env"],
      );
      assert.deepStrictEqual(
        yield* rootsOf("codex_overlay", "codex", {
          config: { homePath: "/fixture/codex", shadowHomePath: "/fixture/codex-shadow" },
        }),
        ["/fixture/codex", "/fixture/codex-shadow"],
      );
      assert.deepStrictEqual(
        yield* rootsOf("codex_managed", "codex", { config: { setupMode: "managed" } }),
        [`${HOME}/.codex`, `${STATE_DIR}/providers/codex/codex_managed/shadow`],
      );

      assert.deepStrictEqual(yield* rootsOf("antigravity_work", "antigravity"), [
        `${STATE_DIR}/providers/antigravity/${profile}/antigravity-acp`,
      ]);

      assert.deepStrictEqual(yield* rootsOf("pi", "pi"), [`${HOME}/.pi/agent/sessions`]);
      assert.deepStrictEqual(
        yield* rootsOf("pi_work", "pi", {
          environment: [variable("PI_CODING_AGENT_SESSION_DIR", "/fixture/pi-work/sessions")],
        }),
        ["/fixture/pi-work/sessions"],
      );

      for (const driver of ["cursor", "opencode", "grok", "someFutureDriver"]) {
        assert.deepStrictEqual(yield* rootsOf(driver, driver), [], driver);
      }
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, HOME),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { CLAUDE_CONFIG_DIR: "/fixture/env-claude" }),
    ),
  );

  it.effect("writes an owner-only manifest and leaves unchanged bytes alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-homes-" });
      const filePath = path.join(stateDir, "agent-homes.json");
      const contents = yield* encodeAgentHomesManifest([
        { instanceId: "codex", driver: "codex", roots: ["/fixture/codex"] },
      ]);

      // The mode is set where the file is created, not only by a chmod after it holds the roots.
      const opened: Array<{ readonly flag: unknown; readonly mode: unknown }> = [];
      const recording: FileSystem.FileSystem = {
        ...fs,
        open: (openPath, options) => {
          if (openPath !== stateDir) opened.push({ flag: options?.flag, mode: options?.mode });
          return fs.open(openPath, options);
        },
      };
      assert.isTrue(
        yield* writeAgentHomesManifest({ filePath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
        ),
      );
      assert.deepStrictEqual(opened, [{ flag: "wx", mode: 0o600 }]);
      const written = yield* fs.stat(filePath);
      assert.strictEqual(written.mode & 0o777, 0o600);
      assert.strictEqual(yield* fs.readFileString(filePath), contents);

      // An atomic replace would give the path a new inode.
      assert.isFalse(yield* writeAgentHomesManifest({ filePath, contents }));
      assert.deepStrictEqual((yield* fs.stat(filePath)).ino, written.ino);
      assert.deepStrictEqual(yield* fs.readDirectory(stateDir), ["agent-homes.json"]);

      const changed = yield* encodeAgentHomesManifest([
        { instanceId: "codex", driver: "codex", roots: ["/fixture/codex-moved"] },
      ]);
      assert.isTrue(yield* writeAgentHomesManifest({ filePath, contents: changed }));
      assert.strictEqual(yield* fs.readFileString(filePath), changed);
      assert.notDeepEqual((yield* fs.stat(filePath)).ino, written.ino);
    }),
  );

  it.effect(
    "publishes each instance's folders and nothing from its settings, environment or auth",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-homes-" });
        const secret = "sk-fixture-Secret-0123456789";
        assert.isTrue(
          yield* syncAgentHomesManifest({
            stateDir,
            instances: {
              [ProviderInstanceId.make("claudeAgent_work")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Work Claude",
                environment: [{ name: "ANTHROPIC_API_KEY", value: secret, sensitive: true }],
                config: { homePath: "/fixture/claude-work", apiKey: secret },
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                environment: [variable("OPENAI_API_KEY", secret)],
                config: { homePath: "/fixture/codex" },
              },
              [ProviderInstanceId.make("cursor")]: {
                driver: ProviderDriverKind.make("cursor"),
                config: { apiKey: secret },
              },
            },
          }),
        );
        const filePath = path.join(stateDir, "agent-homes.json");
        assert.strictEqual(
          yield* fs.readFileString(filePath),
          '{"schema":"s2code-agent-homes.v1","instances":[' +
            '{"instanceId":"claudeAgent_work","driver":"claudeAgent","roots":["/fixture/claude-work/projects"]},' +
            '{"instanceId":"codex","driver":"codex","roots":["/fixture/codex"]},' +
            '{"instanceId":"cursor","driver":"cursor","roots":[]}]}\n',
        );
        assert.strictEqual((yield* fs.stat(filePath)).mode & 0o777, 0o600);
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, HOME),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {}),
      ),
  );
});
