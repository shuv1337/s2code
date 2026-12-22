import type { HistoryEvictionReport, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as SessionRecall from "../mcp/SessionRecallService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { makeHistoryEvictionReport } from "./ThreadBodyEvictionPlanner.ts";
import { LEDGER_STATES_WITH_STUBS } from "./ThreadBodyStub.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

class HistoryEvictionReportError extends Schema.TaggedError<HistoryEvictionReportError>()(
  "HistoryEvictionReportError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the thread history to report on.";
  }
}

export class ThreadBodyEviction extends Context.Service<
  ThreadBodyEviction,
  {
    /** What eviction would do now under the current settings. It changes nothing. */
    readonly report: (options: {
      readonly verify: boolean;
    }) => Effect.Effect<HistoryEvictionReport, HistoryEvictionReportError>;
    /** Whether any of the thread's large bodies may be only in its export now. */
    readonly isEvicted: (threadId: ThreadId) => Effect.Effect<boolean, SqlError.SqlError>;
  }
>()("t3/orchestration-v2/ThreadBodyEvictionService/ThreadBodyEviction") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const viewers = yield* ThreadViewers.ThreadViewers;
  const recall = yield* SessionRecall.SessionRecallService;
  const sql = yield* SqlClient.SqlClient;
  const services = yield* Effect.context<
    Digest.Digest | FileSystem.FileSystem | Path.Path | SqlClient.SqlClient
  >();

  const report = Effect.fn("ThreadBodyEviction.serverReport")(
    function* ({ verify }: { readonly verify: boolean }) {
      const { history } = yield* settings.getSettings;
      return yield* makeHistoryEvictionReport({
        settings: history.offload.eviction,
        stateDir,
        isViewed: viewers.isViewed,
        askArchive: verify ? recall.verify : undefined,
      });
    },
    Effect.mapError((cause) => new HistoryEvictionReportError({ cause })),
    Effect.provide(services),
  );

  const isEvicted = Effect.fn("ThreadBodyEviction.isEvicted")(function* (threadId: ThreadId) {
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_body_archive
      WHERE thread_id = ${threadId} AND state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
    `;
    return rows.length > 0;
  }, NodeSqliteClient.readOnly);

  return ThreadBodyEviction.of({ report, isEvicted });
});

export const layer = Layer.effect(ThreadBodyEviction, make);
