import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { HistoryEvictionReport } from "@t3tools/contracts/historyOffload";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import * as SessionRecall from "../mcp/SessionRecallService.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ThreadBodyLock from "../orchestration-v2/ThreadBodyLock.ts";
import { makeHistoryEvictionReport } from "../orchestration-v2/ThreadBodyEvictionPlanner.ts";
import * as ThreadBodyRestore from "../orchestration-v2/ThreadBodyRestoreService.ts";
import { DatabaseMissingError, formatDatabaseBytes } from "../persistence/DatabaseMaintenance.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readServerSettingsFromDisk } from "../serverSettings.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(HistoryEvictionReport));

const COHORT_LABELS = { children: "Subagent threads", top_level: "Top-level threads" } as const;

const describeReport = (report: HistoryEvictionReport) => {
  const skipped = Object.entries(report.skipped).filter(([, threads]) => threads > 0);
  const { verification } = report;
  return [
    `Dry run: nothing changed. Eviction is ${report.mode === "off" ? "off" : `set to ${report.mode}`}.`,
    ...report.cohorts.map(
      (cohort) =>
        `${COHORT_LABELS[cohort.cohort]}: the next ${cohort.threads} would free ${formatDatabaseBytes(cohort.reclaimableBytes)} from ${cohort.items} items. ${cohort.unreadThreads} more not read.`,
    ),
    ...(skipped.length === 0
      ? []
      : ["Kept:", ...skipped.map(([reason, threads]) => `  ${reason}: ${threads}`)]),
    ...(verification === null
      ? []
      : [
          `Archive: ${verification.verified} of ${verification.checked} checked threads verified, ${verification.unchecked} not checked.`,
          ...Object.entries(verification.failed)
            .filter(([, threads]) => threads > 0)
            .map(([reason, threads]) => `  ${reason}: ${threads}`),
        ]),
  ].join("\n");
};

const evictionReportCommand = Command.make("eviction-report", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the whole report as JSON."),
    Flag.withDefault(false),
  ),
  verify: Flag.Boolean("verify").pipe(
    Flag.withDescription("Also check up to 50 threads against the session archive."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Show which threads' large tool output could leave the database, and what that would free. Only reads, so the server can keep running.",
  ),
  Command.withHandler(
    Effect.fn("cli.history.evictionReport")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(config.dbPath))) {
        return yield* new DatabaseMissingError({ path: config.dbPath });
      }
      const { history } = yield* readServerSettingsFromDisk.pipe(
        Effect.provide(ManagedPolicy.layer.pipe(Layer.provideMerge(ServerConfig.layer(config)))),
      );
      const recall = yield* SessionRecall.SessionRecallService.pipe(
        Effect.provide(SessionRecall.layer.pipe(Layer.provide(ProcessRunner.layer))),
      );
      const report = yield* makeHistoryEvictionReport({
        settings: history.offload.eviction,
        stateDir: config.stateDir,
        askArchive: flags.verify ? recall.verify : undefined,
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath, readonly: true })));
      yield* Console.log(flags.json ? yield* encodeReport(report) : describeReport(report));
    }),
  ),
);

class RestoreTargetError extends Schema.TaggedError<RestoreTargetError>()(
  "RestoreTargetError",
  {},
) {
  override get message(): string {
    return "Name one thread with --thread <id>, or pass --all.";
  }
}

class HistoryRestoreIncompleteError extends Schema.TaggedError<HistoryRestoreIncompleteError>()(
  "HistoryRestoreIncompleteError",
  { failed: Schema.Number },
) {
  override get message(): string {
    return `${this.failed} ${this.failed === 1 ? "thread" : "threads"} could not be restored and stayed archived. Run the command again to retry.`;
  }
}

const restoreCommand = Command.make("restore", {
  ...projectLocationFlags,
  thread: Flag.String("thread").pipe(
    Flag.withDescription("The ID of the thread to restore."),
    Flag.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Restore every archived thread."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Put archived tool output back in the database from this computer's exports. The server can keep running.",
  ),
  Command.withHandler(
    Effect.fn("cli.history.restore")(function* (flags) {
      if (Option.isSome(flags.thread) === flags.all) return yield* new RestoreTargetError();
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(config.dbPath))) {
        return yield* new DatabaseMissingError({ path: config.dbPath });
      }
      yield* Effect.gen(function* () {
        const bodies = yield* ThreadBodyRestore.ThreadBodyRestore;
        const threadIds = Option.isSome(flags.thread)
          ? [ThreadId.make(flags.thread.value)]
          : yield* bodies.evictedThreadIds;
        let failed = 0;
        for (const threadId of threadIds) {
          yield* bodies.restoreThread(threadId).pipe(
            Effect.flatMap((items) =>
              Console.log(
                items === 0
                  ? `${threadId}: nothing archived`
                  : `${threadId}: restored ${items} ${items === 1 ? "item" : "items"}`,
              ),
            ),
            Effect.catchTags({
              ThreadBodyRestoreError: (error) => {
                failed += 1;
                return Console.error(`${threadId}: ${error.message}`);
              },
            }),
          );
        }
        if (threadIds.length === 0) yield* Console.log("No threads are archived.");
        if (failed > 0) return yield* new HistoryRestoreIncompleteError({ failed });
      }).pipe(
        Effect.provide(
          ThreadBodyRestore.layer.pipe(
            Layer.provide(ProjectionMaintenance.layer),
            Layer.provide(ThreadBodyLock.layer),
            Layer.provide(SqlitePersistence.layerCliConfig),
            Layer.provide(ServerConfig.layer(config)),
          ),
        ),
      );
    }),
  ),
);

export const historyCommand = Command.make("history").pipe(
  Command.withDescription("Report what old tool output could leave the database, or put it back."),
  Command.withSubcommands([evictionReportCommand, restoreCommand]),
);
