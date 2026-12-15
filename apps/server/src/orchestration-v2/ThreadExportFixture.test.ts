import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  agentHomesFixtureInstances,
  threadExportFixtureSnapshots,
} from "../../testkit/ThreadExportFixture.ts";
import { encodeAgentHomesManifest } from "../project/AgentHomesManifest.ts";
import { serializeThreadExport } from "./ThreadExportFormat.ts";
import { compressThreadExport } from "./ThreadExportWriter.ts";

// The session indexer's tests read a copy of this folder, so its files change only on purpose:
// T3_WRITE_THREAD_EXPORT_FIXTURE=1 vp test run src/orchestration-v2/ThreadExportFixture.test.ts
const WRITE = process.env.T3_WRITE_THREAD_EXPORT_FIXTURE === "1";
const MANIFEST = "agent-homes.json";
const SUMS = "SHA256SUMS";

const fixtureDir = Effect.gen(function* () {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(new URL("./__fixtures__/thread-export-v1/", import.meta.url));
});

const exportsOf = Effect.gen(function* () {
  const exports = [];
  for (const snapshot of Object.values(threadExportFixtureSnapshots)) {
    const result = yield* serializeThreadExport(snapshot);
    if (result._tag !== "Serialized") return assert.fail(`skipped: ${result.reason}`);
    exports.push(result);
  }
  return exports;
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))(
  "thread-export-v1 fixture",
  (it) => {
    it.effect("regenerates to the committed streams, revisions and manifest", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fixtureDir;
        const exports = yield* exportsOf;
        const manifest = yield* encodeAgentHomesManifest(agentHomesFixtureInstances);
        if (WRITE) {
          for (const { fileName, bytes } of exports) {
            yield* fs.writeFile(path.join(directory, fileName), yield* compressThreadExport(bytes));
          }
          yield* fs.writeFileString(path.join(directory, MANIFEST), manifest);
        }

        // Compressed bytes may differ between zstd versions, so the stream is what must match.
        for (const { fileName, bytes, exportRevision } of exports) {
          const stream = new Uint8Array(
            NodeZlib.zstdDecompressSync(yield* fs.readFile(path.join(directory, fileName))),
          );
          assert.deepStrictEqual(stream, bytes, fileName);
          const header = new TextDecoder().decode(stream.subarray(0, stream.indexOf(0x0a)));
          assert.strictEqual(JSON.parse(header).exportRevision, exportRevision, fileName);
        }
        assert.strictEqual(yield* fs.readFileString(path.join(directory, MANIFEST)), manifest);
      }),
    );

    it.effect("matches its SHA256SUMS", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const directory = yield* fixtureDir;
        const names = [MANIFEST, ...(yield* exportsOf).map((entry) => entry.fileName)].toSorted();
        const sums = yield* Effect.forEach(names, (name) =>
          Effect.map(
            Effect.flatMap(fs.readFile(path.join(directory, name)), (file) =>
              digest.digestHex(Digest.sha256, file),
            ),
            (sum) => `${sum}  ${name}\n`,
          ),
        );
        if (WRITE) yield* fs.writeFileString(path.join(directory, SUMS), sums.join(""));

        assert.strictEqual(yield* fs.readFileString(path.join(directory, SUMS)), sums.join(""));
      }),
    );
  },
);
