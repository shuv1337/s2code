// @effect-diagnostics anyUnknownInErrorContext:off nodeBuiltinImport:off - ScratchStack.deploy is typed with `any` in its error channel by Alchemy; crypto generates a real Ed25519 PEM fixture.
import * as NodeCrypto from "node:crypto";
import { inMemoryState } from "alchemy/State";
import * as Test from "@alchemy.run/test/Vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { PublishClientConfig, reconcileEnvFile } from "./clientConfig.ts";

describe("reconcileEnvFile", () => {
  it("replaces stale values and keeps unrelated lines", () => {
    const existing = "KEEP=yes\nA=old\n# comment\n";
    expect(reconcileEnvFile(existing, { A: "new", B: "2" })).toBe(
      "KEEP=yes\nA=new\n# comment\nB=2\n",
    );
  });
});

const { test } = Test.make({
  providers: Layer.empty,
  state: inMemoryState(),
});

const FIXTURE_MINT_PUBLIC_KEY = NodeCrypto.generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).publicKey;

const clientConfig = (url: string) => ({
  url,
  cloudMintPublicKey: FIXTURE_MINT_PUBLIC_KEY,
});

describe("PublishClientConfig", () => {
  test.provider("writes the env file on deploy and skips an unchanged redeploy", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      yield* fs.writeFileString(target, "KEEP=yes\n");
      const configured = Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
        ),
      );

      yield* stack
        .deploy(PublishClientConfig(clientConfig("https://relay.example.com")))
        .pipe(configured);
      const first = yield* fs.readFileString(target);
      expect(first).toContain("KEEP=yes\n");
      expect(first).toContain("T3CODE_RELAY_URL=https://relay.example.com\n");
      const mintLine = first
        .split("\n")
        .find((line) => line.startsWith("T3CODE_CLOUD_MINT_PUBLIC_KEY="));
      expect(mintLine).toBeDefined();
      const escapedMintKey = mintLine!.slice("T3CODE_CLOUD_MINT_PUBLIC_KEY=".length);
      expect(escapedMintKey).toContain("\\n");
      expect(
        NodeCrypto.createPublicKey(escapedMintKey.replace(/\\n/gu, "\n"))
          .export({ type: "spki", format: "der" })
          .equals(
            NodeCrypto.createPublicKey(FIXTURE_MINT_PUBLIC_KEY).export({
              type: "spki",
              format: "der",
            }),
          ),
      ).toBe(true);
      expect(first).not.toContain("T3CODE_MOBILE_OTLP_TRACES_");
      expect(first).not.toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_");

      yield* fs.writeFileString(target, `${first}MANUAL=1\n`);
      yield* stack
        .deploy(PublishClientConfig(clientConfig("https://relay.example.com")))
        .pipe(configured);
      expect(yield* fs.readFileString(target)).toContain("MANUAL=1\n");

      yield* stack
        .deploy(PublishClientConfig(clientConfig("https://relay-v2.example.com")))
        .pipe(configured);
      const third = yield* fs.readFileString(target);
      expect(third).toContain("T3CODE_RELAY_URL=https://relay-v2.example.com\n");
      expect(third).not.toContain("https://relay.example.com");
      expect(third).not.toContain("T3CODE_MOBILE_OTLP_TRACES_");
      expect(third).not.toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_");
      expect(third).toContain("KEEP=yes\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("writes only relay URL and mint key without tracing lines", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-no-axiom-" });
      const target = path.join(dir, "client.env");
      yield* stack
        .deploy(
          PublishClientConfig({
            url: "https://relay.s2code.dev",
            cloudMintPublicKey: FIXTURE_MINT_PUBLIC_KEY,
          }),
        )
        .pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
            ),
          ),
        );
      const written = yield* fs.readFileString(target);
      expect(written).toContain("T3CODE_RELAY_URL=https://relay.s2code.dev\n");
      expect(written).toContain("T3CODE_CLOUD_MINT_PUBLIC_KEY=");
      expect(written).not.toContain("T3CODE_MOBILE_OTLP_TRACES_");
      expect(written).not.toContain("T3CODE_RELAY_CLIENT_OTLP_TRACES_");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("fails when the worker has no url rather than publishing an empty relay", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      const exit = yield* stack
        .deploy(
          PublishClientConfig({ ...clientConfig("https://relay.example.com"), url: undefined }),
        )
        .pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
            ),
          ),
          Effect.exit,
        );
      expect(exit._tag).toBe("Failure");
      expect(String(exit)).toContain("RelayUrlUnavailableError");
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("refuses a value with a line break rather than corrupting the file", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      const exit = yield* stack
        .deploy(
          PublishClientConfig({
            ...clientConfig("https://relay.example.com\nINJECTED=1"),
          }),
        )
        .pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
            ),
          ),
          Effect.exit,
        );
      expect(exit._tag).toBe("Failure");
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
