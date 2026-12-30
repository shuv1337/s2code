import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATOR_MAX_TRIALS,
  type OrchestratorRecordTrialsInput,
  type OrchestratorTrialInput,
  type OrchestratorWeightsSnapshot,
} from "@t3tools/contracts/orchestratorWeights";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OrchestratorWeights from "./OrchestratorWeights.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

const makeTrial = (
  overrides: Partial<OrchestratorTrialInput> & {
    readonly scores: OrchestratorTrialInput["scores"];
  },
): OrchestratorTrialInput => ({
  instanceId: overrides.instanceId ?? codex,
  model: overrides.model ?? "gpt-6.1-sol",
  task: overrides.task ?? "Fix parser edge case",
  scores: overrides.scores,
  ...(overrides.note === undefined ? {} : { note: overrides.note }),
  ...(overrides.threadId === undefined
    ? { trialKey: overrides.trialKey ?? overrides.task ?? "parser-trial" }
    : { threadId: overrides.threadId }),
});

const makeEnvLayer = (enabled: boolean) =>
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-orchestrator-weights-" }),
    ServerSettings.layerTest({ projectOrchestrationEnabled: enabled }),
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const buildStoreInstance = Effect.map(
  Layer.build(OrchestratorWeights.layer),
  Context.get(OrchestratorWeights.OrchestratorWeights),
);

describe("OrchestratorWeights", () => {
  it.effect("gates snapshot, stream, record and clear when project orchestration is disabled", () =>
    Effect.gen(function* () {
      const weights = yield* buildStoreInstance;
      const input: OrchestratorRecordTrialsInput = {
        trials: [makeTrial({ scores: { correctness: 90 } })],
      };

      const snapshotError = yield* weights.snapshot().pipe(Effect.flip);
      expect(snapshotError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "disabled",
        detail: expect.stringContaining("Settings → Labs"),
      });

      const streamError = yield* weights.changes.pipe(Stream.runCollect, Effect.flip);
      expect(streamError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "disabled",
      });

      const recordError = yield* weights.recordTrials(input).pipe(Effect.flip);
      expect(recordError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "disabled",
      });

      const clearError = yield* weights.clearTrials({}).pipe(Effect.flip);
      expect(clearError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "disabled",
      });
    }).pipe(Effect.scoped, Effect.provide(makeEnvLayer(false))),
  );

  it.effect(
    "tolerates missing file, streams updates, and round-trips across a fresh layer instance",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const first = yield* buildStoreInstance;

        const empty = yield* first.snapshot();
        expect(empty.models).toEqual([]);
        expect(empty.recentTrials).toEqual([]);
        expect(empty.trialCount).toBe(0);
        expect(empty.updatedAt).toBeNull();

        const subscribed = yield* Deferred.make<void>();
        const collected = yield* first.changes.pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);

        const t1 = IsoDateTime.make("2026-12-27T10:00:00.000Z");
        const t2 = IsoDateTime.make("2026-12-27T10:05:00.000Z");
        yield* first.recordTrials(
          {
            trials: [
              makeTrial({
                instanceId: codex,
                model: "gpt-6.1-sol",
                scores: { correctness: 90, time: 70 },
                threadId: ThreadId.make("thread-trial-1"),
              }),
            ],
          },
          t1,
        );
        const recorded = yield* first.recordTrials(
          {
            trials: [
              makeTrial({
                instanceId: claude,
                model: "claude-sonnet-5-5",
                scores: { correctness: 80, quality: 85 },
                threadId: ThreadId.make("thread-trial-2"),
              }),
            ],
          },
          t2,
        );

        const emissions = Array.from(
          yield* Fiber.join(collected),
        ) as Array<OrchestratorWeightsSnapshot>;
        expect(emissions.map((item) => item.trialCount)).toEqual([0, 1, 2]);
        expect(recorded.trialCount).toBe(2);
        expect(recorded.updatedAt).toBe(t2);

        const entries = yield* fs.readDirectory(config.stateDir);
        expect(entries).toContain(OrchestratorWeights.ORCHESTRATOR_WEIGHTS_FILE_NAME);
        expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
        expect(
          yield* fs.exists(
            path.join(config.stateDir, OrchestratorWeights.ORCHESTRATOR_WEIGHTS_FILE_NAME),
          ),
        ).toBe(true);

        const second = yield* buildStoreInstance;
        const reloaded = yield* second.snapshot();
        expect(reloaded).toEqual(recorded);
      }).pipe(Effect.scoped, Effect.provide(makeEnvLayer(true))),
  );

  it.effect("rejects empty scores and accepts a zero score", () =>
    Effect.gen(function* () {
      const weights = yield* buildStoreInstance;

      const emptyError = yield* weights
        .recordTrials({
          trials: [makeTrial({ scores: {} })],
        })
        .pipe(Effect.flip);
      expect(emptyError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "writeFailed",
      });

      const unknownOnlyError = yield* weights
        .recordTrials({
          trials: [
            makeTrial({
              scores: { vibes: 95 } as unknown as OrchestratorTrialInput["scores"],
            }),
          ],
        })
        .pipe(Effect.flip);
      expect(unknownOnlyError._tag).toBe("OrchestratorWeightsError");

      const zeroSnapshot = yield* weights.recordTrials(
        {
          trials: [
            makeTrial({
              model: "zero-model",
              scores: { correctness: 0 },
            }),
          ],
        },
        IsoDateTime.make("2026-12-27T11:00:00.000Z"),
      );
      expect(zeroSnapshot.trialCount).toBe(1);
      expect(zeroSnapshot.models[0]).toMatchObject({
        model: "zero-model",
        trialCount: 1,
        weightedScore: 0,
      });
    }).pipe(Effect.scoped, Effect.provide(makeEnvLayer(true))),
  );

  it.effect.each([
    { label: "threadId", identity: { threadId: ThreadId.make("thread-repeat") } },
    { label: "trialKey", identity: { trialKey: "parser-trial" } },
  ])(
    "keeps the last of five deliveries identified by $label within and across calls",
    ({ identity }) =>
      Effect.gen(function* () {
        const weights = yield* buildStoreInstance;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filePath = path.join(
          config.stateDir,
          OrchestratorWeights.ORCHESTRATOR_WEIGHTS_FILE_NAME,
        );
        const deliveries = [40, 50, 60, 70, 80].map((correctness) =>
          makeTrial({ ...identity, scores: { correctness } }),
        );

        const batch = yield* weights.recordTrials({ trials: deliveries });
        expect(batch).toMatchObject({
          trialCount: 1,
          models: [{ trialCount: 1, confidence: "low", weightedScore: 80 }],
        });
        expect(JSON.parse(yield* fs.readFileString(filePath))).toMatchObject({
          trials: [{ ...identity, scores: { correctness: 80 } }],
        });

        for (const trial of deliveries.toReversed()) {
          const recorded = yield* weights.recordTrials({ trials: [trial] });
          expect(recorded).toMatchObject({
            trialCount: 1,
            models: [{ trialCount: 1, confidence: "low", weightedScore: trial.scores.correctness }],
          });
        }
        expect(JSON.parse(yield* fs.readFileString(filePath))).toMatchObject({
          trials: [{ ...identity, scores: { correctness: 40 } }],
        });
      }).pipe(Effect.scoped, Effect.provide(makeEnvLayer(true))),
  );

  it.effect.each(["record", "clear"] as const)(
    "publishes an interrupted %s after the disk rename",
    (operation) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const input = { trials: [makeTrial({ scores: { correctness: 90 } })] };
        if (operation === "clear") {
          yield* (yield* buildStoreInstance).recordTrials(input);
        }

        const renamed = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const finishedRename = yield* Deferred.make<void>();
        const store = yield* buildStoreInstance.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              fs
                .rename(from, to)
                .pipe(
                  Effect.andThen(Deferred.succeed(renamed, undefined)),
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(Deferred.succeed(finishedRename, undefined)),
                  Effect.asVoid,
                ),
          }),
        );
        const subscribed = yield* Deferred.make<void>();
        const updates = yield* store.changes.pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);

        const mutation = operation === "record" ? store.recordTrials(input) : store.clearTrials({});
        const writer = yield* Effect.forkChild(mutation);
        yield* Effect.raceFirst(Deferred.await(renamed), Fiber.join(writer));
        yield* Effect.sync(() => writer.interruptUnsafe());
        yield* Deferred.succeed(resume, undefined);
        expect(Exit.hasInterrupts(yield* Fiber.await(writer))).toBe(true);
        expect(yield* Deferred.isDone(finishedRename)).toBe(true);

        const [before, after] = yield* Fiber.join(updates);
        expect(before?.trialCount).toBe(operation === "record" ? 0 : 1);
        expect(after?.trialCount).toBe(operation === "record" ? 1 : 0);
        expect(yield* store.snapshot()).toEqual(after);
        expect(
          (yield* fs.readDirectory(config.stateDir)).filter((name) => name.endsWith(".tmp")),
        ).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(makeEnvLayer(true))),
  );

  it.effect(
    "caps persisted trials at ORCHESTRATOR_MAX_TRIALS dropping oldest, and clears some or all",
    () =>
      Effect.gen(function* () {
        const weights = yield* buildStoreInstance;

        for (let batch = 0; batch < 11; batch += 1) {
          const count = batch === 10 ? 5 : 50;
          const baseIndex = batch * 50;
          const trials = Array.from({ length: count }, (_, offset) => {
            const index = baseIndex + offset;
            return makeTrial({
              model: index < 5 ? "oldest-dropped" : "kept-model",
              task: `Trial #${index}`,
              scores: { correctness: 80 },
            });
          });
          const stamp = IsoDateTime.make(
            DateTime.formatIso(
              DateTime.add(DateTime.makeUnsafe("2026-12-27T00:00:00.000Z"), { minutes: batch }),
            ),
          );
          yield* weights.recordTrials({ trials }, stamp);
        }

        const capped = yield* weights.snapshot();
        expect(capped.trialCount).toBe(ORCHESTRATOR_MAX_TRIALS);
        expect(capped.models.map((entry) => [entry.model, entry.trialCount])).toEqual([
          ["kept-model", ORCHESTRATOR_MAX_TRIALS],
        ]);

        const removeId = capped.recentTrials[0]!.id;
        const afterPartialClear = yield* weights.clearTrials({ trialIds: [removeId] });
        expect(afterPartialClear.trialCount).toBe(ORCHESTRATOR_MAX_TRIALS - 1);
        expect(afterPartialClear.recentTrials.some((trial) => trial.id === removeId)).toBe(false);

        const afterFullClear = yield* weights.clearTrials({});
        expect(afterFullClear.trialCount).toBe(0);
        expect(afterFullClear.models).toEqual([]);
        expect(afterFullClear.recentTrials).toEqual([]);
        expect(afterFullClear.updatedAt).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(makeEnvLayer(true))),
  );

  it.effect("returns readFailed instead of crashing when the persisted JSON file is corrupt", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filePath = path.join(
        config.stateDir,
        OrchestratorWeights.ORCHESTRATOR_WEIGHTS_FILE_NAME,
      );

      yield* fs.writeFileString(filePath, "{corrupt-json");
      const weights = yield* buildStoreInstance;

      const snapshotError = yield* weights.snapshot().pipe(Effect.flip);
      expect(snapshotError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "readFailed",
      });

      const recordError = yield* weights
        .recordTrials({
          trials: [makeTrial({ scores: { correctness: 75 } })],
        })
        .pipe(Effect.flip);
      expect(recordError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "readFailed",
      });

      const selectiveClearError = yield* weights
        .clearTrials({ trialIds: ["trial:1" as never] })
        .pipe(Effect.flip);
      expect(selectiveClearError).toMatchObject({
        _tag: "OrchestratorWeightsError",
        reason: "readFailed",
      });
    }).pipe(Effect.scoped, Effect.provide(makeEnvLayer(true))),
  );
});
