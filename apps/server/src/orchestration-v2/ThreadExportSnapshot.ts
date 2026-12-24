import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { ThreadExportSnapshot } from "./ThreadExportFormat.ts";

export class ThreadExportSnapshotReadError extends Schema.TaggedError<ThreadExportSnapshotReadError>()(
  "ThreadExportSnapshotReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a thread's stored rows for export.";
  }
}

/** No cause: a JSON syntax error quotes the stored text, and exports are unredacted. */
export class ThreadExportStoredJsonError extends Schema.TaggedError<ThreadExportStoredJsonError>()(
  "ThreadExportStoredJsonError",
  { table: Schema.Literals(["threads", "provider_threads", "runs", "messages", "turn_items"]) },
) {
  override get message(): string {
    return `A stored ${this.table} payload is not valid JSON.`;
  }
}

const parseStoredJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface ThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly provider_instance_id: string | null;
  readonly default_provider: string;
  readonly created_at: string;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly payload_json: string;
}

interface ProviderThreadRow {
  readonly provider_thread_id: string;
  readonly driver: string | null;
  readonly provider_instance_id: string | null;
  readonly payload_json: string;
}

interface RunRow {
  readonly run_id: string;
  readonly ordinal: number;
  readonly provider_instance_id: string | null;
  readonly provider: string;
  readonly provider_thread_id: string | null;
  readonly status: string;
  readonly requested_at: string;
  readonly completed_at: string | null;
  readonly payload_json: string;
}

interface MessageRow {
  readonly message_id: string;
  readonly run_id: string | null;
  readonly role: string;
  readonly streaming: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface TurnItemRow {
  readonly turn_item_id: string;
  readonly run_id: string | null;
  readonly ordinal: number;
  readonly type: string;
  readonly status: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

/**
 * One thread's rows from one short read transaction, parsed after it closes so a large thread does
 * not hold the WAL snapshot open. Unordered: the serializer sorts. `includeRaw` keeps each turn
 * item's stored text, so a later compare-and-swap can prove the row has not changed since.
 */
export const readThreadExportSnapshot = Effect.fn("ThreadExportSnapshot.read")(function* (
  threadId: ThreadId,
  options: { readonly includeRaw?: boolean } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [thread] = yield* sql<ThreadRow>`
          SELECT thread_id, project_id, title, provider_instance_id, default_provider,
            created_at, archived_at, deleted_at, payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
        `;
        if (thread === undefined) return undefined;
        const [project] = yield* sql<{ readonly title: string; readonly workspace_root: string }>`
          SELECT title, workspace_root FROM projection_projects
          WHERE project_id = ${thread.project_id}
        `;
        const providerThreads = yield* sql<ProviderThreadRow>`
          SELECT provider_thread_id, driver, provider_instance_id, payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE thread_id = ${threadId}
        `;
        const runs = yield* sql<RunRow>`
          SELECT run_id, ordinal, provider_instance_id, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
        `;
        const messages = yield* sql<MessageRow>`
          SELECT message_id, run_id, role, streaming, created_at, updated_at, payload_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId}
        `;
        const turnItems = yield* sql<TurnItemRow>`
          SELECT turn_item_id, run_id, ordinal, type, status, updated_at, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
        `;
        return { thread, project, providerThreads, runs, messages, turnItems };
      }),
    )
    .pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new ThreadExportSnapshotReadError({ cause })),
    );
  if (rows === undefined) return Option.none<ThreadExportSnapshot>();

  const payloadOf = (table: ThreadExportStoredJsonError["table"], json: string) =>
    Effect.fromOption(parseStoredJson(json), () => new ThreadExportStoredJsonError({ table }));
  const { thread } = rows;
  const snapshot: ThreadExportSnapshot = {
    thread: {
      threadId: thread.thread_id,
      projectId: thread.project_id,
      title: thread.title,
      // Rows from before the instance column kept the instance ID in `default_provider`.
      providerInstanceId: thread.provider_instance_id ?? thread.default_provider,
      createdAt: thread.created_at,
      archivedAt: thread.archived_at,
      deletedAt: thread.deleted_at,
      payload: yield* payloadOf("threads", thread.payload_json),
    },
    project:
      rows.project === undefined
        ? null
        : { path: rows.project.workspace_root, name: rows.project.title },
    providerThreads: yield* Effect.forEach(rows.providerThreads, (row) =>
      Effect.map(payloadOf("provider_threads", row.payload_json), (payload) => ({
        providerThreadId: row.provider_thread_id,
        driver: row.driver,
        providerInstanceId: row.provider_instance_id,
        payload,
      })),
    ),
    runs: yield* Effect.forEach(rows.runs, (row) =>
      Effect.map(payloadOf("runs", row.payload_json), (payload) => ({
        runId: row.run_id,
        ordinal: row.ordinal,
        providerInstanceId: row.provider_instance_id ?? row.provider,
        providerThreadId: row.provider_thread_id,
        status: row.status,
        requestedAt: row.requested_at,
        completedAt: row.completed_at,
        payload,
      })),
    ),
    messages: yield* Effect.forEach(rows.messages, (row) =>
      Effect.map(payloadOf("messages", row.payload_json), (payload) => ({
        messageId: row.message_id,
        runId: row.run_id,
        role: row.role,
        streaming: row.streaming !== 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        payload,
      })),
    ),
    turnItems: yield* Effect.forEach(rows.turnItems, (row) =>
      Effect.map(payloadOf("turn_items", row.payload_json), (payload) => ({
        turnItemId: row.turn_item_id,
        runId: row.run_id,
        ordinal: row.ordinal,
        type: row.type,
        status: row.status,
        updatedAt: row.updated_at,
        payload,
        ...(options.includeRaw === true ? { payloadJson: row.payload_json } : {}),
      })),
    ),
  };
  return Option.some(snapshot);
});
