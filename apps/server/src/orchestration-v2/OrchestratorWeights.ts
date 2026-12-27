import { IsoDateTime, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATOR_MAX_TRIALS,
  OrchestratorClearTrialsInput,
  OrchestratorRecordTrialsInput,
  OrchestratorTrial,
  OrchestratorTrialId,
  OrchestratorWeightsError,
  type OrchestratorWeightsSnapshot,
  orchestratorTrialKey,
  summarizeOrchestratorTrials,
} from "@t3tools/contracts/orchestratorWeights";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

export const ORCHESTRATOR_WEIGHTS_FILE_NAME = "orchestrator-weights.json";

const PersistedOrchestratorWeights = Schema.Struct({
  version: Schema.Literal(1),
  trials: Schema.Array(OrchestratorTrial),
});

const PersistedOrchestratorWeightsJson = fromJsonStringPretty(PersistedOrchestratorWeights);
const decodePersistedWeights = Schema.decodeUnknownEffect(PersistedOrchestratorWeightsJson);
const encodePersistedWeights = Schema.encodeEffect(PersistedOrchestratorWeightsJson);
const decodeRecordTrialsInput = Schema.decodeUnknownEffect(OrchestratorRecordTrialsInput);
const decodeClearTrialsInput = Schema.decodeUnknownEffect(OrchestratorClearTrialsInput);
const decodeIsoDateTime = Schema.decodeUnknownEffect(IsoDateTime);

const compareNewestFirst = (left: OrchestratorTrial, right: OrchestratorTrial): number =>
  left.recordedAt < right.recordedAt ? 1 : left.recordedAt > right.recordedAt ? -1 : 0;

const DISABLED_DETAIL = TrimmedNonEmptyString.make(
  "Enable project orchestration in Settings → Labs for this environment.",
);
const READ_FAILED_DETAIL = TrimmedNonEmptyString.make(
  "Recorded Orchestrator model trials could not be read from disk.",
);
const CORRUPT_DETAIL = TrimmedNonEmptyString.make(
  "Recorded Orchestrator model trials on disk are corrupt or unreadable.",
);
const INVALID_TRIAL_DETAIL = TrimmedNonEmptyString.make(
  "Each recorded trial must judge at least one rubric criterion from 0 to 100.",
);
const WRITE_FAILED_DETAIL = TrimmedNonEmptyString.make(
  "Could not save Orchestrator model trials to disk.",
);

interface SequencedSnapshot {
  readonly seq: number;
  readonly snapshot: OrchestratorWeightsSnapshot;
}

export class OrchestratorWeights extends Context.Service<
  OrchestratorWeights,
  {
    readonly snapshot: () => Effect.Effect<OrchestratorWeightsSnapshot, OrchestratorWeightsError>;
    readonly changes: Stream.Stream<OrchestratorWeightsSnapshot, OrchestratorWeightsError>;
    readonly recordTrials: (
      input: OrchestratorRecordTrialsInput,
      now?: IsoDateTime | DateTime.Utc,
    ) => Effect.Effect<OrchestratorWeightsSnapshot, OrchestratorWeightsError>;
    readonly clearTrials: (
      input: OrchestratorClearTrialsInput,
    ) => Effect.Effect<OrchestratorWeightsSnapshot, OrchestratorWeightsError>;
  }
>()("t3/orchestration-v2/OrchestratorWeights") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const filePath = path.join(config.stateDir, ORCHESTRATOR_WEIGHTS_FILE_NAME);
  const lock = yield* Semaphore.make(1);
  const sequence = yield* Ref.make(0);
  const updates = yield* PubSub.sliding<SequencedSnapshot>(1);

  const mapFailure =
    (reason: OrchestratorWeightsError["reason"], detail: OrchestratorWeightsError["detail"]) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorWeightsError, R> =>
      effect.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("orchestrator weights operation failed", { reason, cause }),
        ),
        Effect.mapError((_cause) => new OrchestratorWeightsError({ reason, detail })),
      );

  const requireEnabled = settings.getSettings.pipe(
    mapFailure("readFailed", READ_FAILED_DETAIL),
    Effect.filterOrFail(
      (current) => current.projectOrchestrationEnabled === true,
      () => new OrchestratorWeightsError({ reason: "disabled", detail: DISABLED_DETAIL }),
    ),
    Effect.asVoid,
  );

  const readTrials = Effect.gen(function* () {
    const raw = yield* fileSystem.readFileString(filePath).pipe(
      Effect.map((contents): string | null => contents),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      mapFailure("readFailed", READ_FAILED_DETAIL),
    );
    if (raw === null) return [] as ReadonlyArray<OrchestratorTrial>;
    const decoded = yield* decodePersistedWeights(raw).pipe(
      mapFailure("readFailed", CORRUPT_DETAIL),
    );
    return [...decoded.trials].sort(compareNewestFirst).slice(0, ORCHESTRATOR_MAX_TRIALS);
  });

  const writeTrials = Effect.fn("OrchestratorWeights.writeTrials")(function* (
    trials: ReadonlyArray<OrchestratorTrial>,
  ) {
    const encoded = yield* encodePersistedWeights({ version: 1, trials }).pipe(
      mapFailure("writeFailed", WRITE_FAILED_DETAIL),
    );
    const uuid = yield* random.uuidV4().pipe(mapFailure("writeFailed", WRITE_FAILED_DETAIL));
    const tempPath = `${filePath}.${uuid}.tmp`;
    yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
      yield* fileSystem.writeFileString(tempPath, `${encoded}\n`);
      yield* fileSystem.rename(tempPath, filePath);
    }).pipe(
      Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      mapFailure("writeFailed", WRITE_FAILED_DETAIL),
    );
  });

  // Covered by the enclosing recordTrials or clearTrials span.
  const publishSnapshot = Effect.fnUntraced(function* (trials: ReadonlyArray<OrchestratorTrial>) {
    const next = summarizeOrchestratorTrials(trials);
    const seq = yield* Ref.updateAndGet(sequence, (current) => current + 1);
    yield* PubSub.publish(updates, { seq, snapshot: next });
    return next;
  });

  const readSequencedSnapshot = lock.withPermits(1)(
    Effect.gen(function* () {
      yield* requireEnabled;
      const trials = yield* readTrials;
      const seq = yield* Ref.get(sequence);
      return { seq, snapshot: summarizeOrchestratorTrials(trials) };
    }),
  );

  const snapshot: OrchestratorWeights["Service"]["snapshot"] = Effect.fn(
    "OrchestratorWeights.snapshot",
  )(function* () {
    const current = yield* readSequencedSnapshot;
    return current.snapshot;
  });

  const changes: OrchestratorWeights["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading under the lock so mutations during setup are neither missed nor replayed.
      const subscription = yield* PubSub.subscribe(updates);
      const initial = yield* readSequencedSnapshot;
      return Stream.concat(
        Stream.make(initial.snapshot),
        Stream.fromSubscription(subscription).pipe(
          Stream.filter((update) => update.seq > initial.seq),
          Stream.map((update) => update.snapshot),
        ),
      );
    }),
  );

  const recordTrials: OrchestratorWeights["Service"]["recordTrials"] = Effect.fn(
    "OrchestratorWeights.recordTrials",
  )(function* (input, now) {
    const validated = yield* decodeRecordTrialsInput(input).pipe(
      mapFailure("writeFailed", INVALID_TRIAL_DETAIL),
    );
    const rawNow =
      now === undefined
        ? DateTime.formatIso(yield* DateTime.now)
        : typeof now === "string"
          ? now
          : DateTime.formatIso(now);
    const recordedAt = yield* decodeIsoDateTime(rawNow).pipe(
      mapFailure("writeFailed", WRITE_FAILED_DETAIL),
    );
    yield* requireEnabled;
    const existing = yield* readTrials;
    const incomingByKey = new Map<string, OrchestratorTrial>();
    const incomingWithoutKey: Array<OrchestratorTrial> = [];
    for (const trial of validated.trials) {
      const uuid = yield* random.uuidV4().pipe(mapFailure("writeFailed", WRITE_FAILED_DETAIL));
      const created: OrchestratorTrial = {
        ...trial,
        id: OrchestratorTrialId.make(`trial:${uuid}`),
        recordedAt,
      };
      const key = orchestratorTrialKey(created);
      if (key === undefined) {
        incomingWithoutKey.push(created);
      } else {
        incomingByKey.set(key, created);
      }
    }
    const retained = existing.filter((trial) => {
      const key = orchestratorTrialKey(trial);
      return key === undefined || !incomingByKey.has(key);
    });
    const incomingNewestFirst = [...incomingWithoutKey, ...incomingByKey.values()].reverse();
    const nextTrials = [...incomingNewestFirst, ...retained]
      .sort(compareNewestFirst)
      .slice(0, ORCHESTRATOR_MAX_TRIALS);
    yield* writeTrials(nextTrials);
    return yield* publishSnapshot(nextTrials);
  }, lock.withPermits(1));

  const clearTrials: OrchestratorWeights["Service"]["clearTrials"] = Effect.fn(
    "OrchestratorWeights.clearTrials",
  )(function* (input) {
    const validated = yield* decodeClearTrialsInput(input).pipe(
      mapFailure("writeFailed", WRITE_FAILED_DETAIL),
    );
    yield* requireEnabled;
    if (validated.trialIds === undefined) {
      yield* writeTrials([]);
      return yield* publishSnapshot([]);
    }
    const existing = yield* readTrials;
    const removeIds = new Set<string>(validated.trialIds);
    const nextTrials = existing.filter((trial) => !removeIds.has(trial.id));
    yield* writeTrials(nextTrials);
    return yield* publishSnapshot(nextTrials);
  }, lock.withPermits(1));

  return OrchestratorWeights.of({
    snapshot,
    changes,
    recordTrials,
    clearTrials,
  });
});

export const layer = Layer.effect(OrchestratorWeights, make);
