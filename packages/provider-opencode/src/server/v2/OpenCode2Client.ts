import * as Path from "effect/Path";
import { causeErrorTag } from "@t3tools/shared/observability";
import { Event, OpenCode } from "@opencode/client/effect";
import { OpenCodeEvent } from "@opencode/protocol/groups/event";
import { Mcp } from "@opencode/schema/mcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  EXECUTION_ENDS,
  imagePreviewMime,
  NativeImageJob,
  OpenCode2Client,
  OpenCode2ImageError,
  OpenCode2SilentStreamError,
  ScriptJobs,
  ShellJobs,
  type NativeMcpMatchOutcome,
  type OpenCode2Api,
  type OpenCode2StreamEvent,
  type OpenCode2UnreadableStart,
  type OpenCode2UnreadableTerminal,
} from "./OpenCode2ClientService.ts";
export {
  imagePreviewMime,
  OpenCode2Client,
  OpenCode2ImageError,
  OpenCode2SilentStreamError,
  type NativeMcpMatchOutcome,
  type OpenCode2Api,
  type OpenCode2StreamEvent,
  type OpenCode2UnreadableStart,
  type OpenCode2UnreadableTerminal,
};
import { readServerUsageLimits } from "./usageLimits.ts";

import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";

/** OpenCode 2 accepts only HTTP Basic auth, always with this user name. */
const OPENCODE_USERNAME = "opencode";

const isExecutionEnd = (type: string): type is (typeof EXECUTION_ENDS)[number] =>
  (EXECUTION_ENDS as ReadonlyArray<string>).includes(type);

const decodeJobs = Schema.decodeUnknownEffect(
  Schema.Struct({ data: Schema.Array(Schema.Unknown) }),
);
const decodeImageJob = Schema.decodeUnknownOption(NativeImageJob);

const ConfigEntries = Schema.Array(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("directory") }),
    Schema.Struct({
      type: Schema.Literal("document"),
      info: Schema.Struct({
        mcp: Schema.optionalKey(
          Schema.Struct({
            servers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
          }),
        ),
      }),
      experimental: Schema.optionalKey(
        Schema.Struct({
          diagnostics: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
        }),
      ),
    }),
  ]),
);
const NativeLocalMcp = Schema.Struct({
  type: Schema.Literal("local"),
  command: Schema.NonEmptyArray(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  environment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  disabled: Schema.optionalKey(Schema.Boolean),
});
export type NativeLocalMcp = typeof NativeLocalMcp.Type;
const decodeNativeLocalMcp = Schema.decodeUnknownOption(NativeLocalMcp);

const NativeMcpLocalLaunch = Schema.Struct({
  type: Schema.Literal("local"),
  command: Schema.String,
  argCount: Schema.Int,
  cwd: Schema.String,
  envKeys: Schema.Array(Schema.String),
});
const NativeMcpLaunch = Schema.Union([
  NativeMcpLocalLaunch,
  Schema.Struct({ type: Schema.Literal("remote") }),
]);
export type NativeMcpLaunchSummary = typeof NativeMcpLaunch.Type;
const decodeNativeMcpLaunch = Schema.decodeUnknownOption(NativeMcpLaunch);

const McpStatuses = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Struct({ status: Schema.String }),
      launch: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
const McpMatchesResponse = Schema.Struct({
  data: Schema.Struct({
    matches: Schema.Boolean,
  }),
});
const encodeMcpServerConfig = Schema.encodeUnknownEffect(Mcp.ServerConfig);

export interface NativeMcpSnapshot {
  readonly servers: ReadonlyMap<string, NativeLocalMcp | undefined>;
  readonly statusByName: ReadonlyMap<string, string>;
  readonly launchByName: ReadonlyMap<string, NativeMcpLaunchSummary>;
}

// Shuvcode reports parse/load failures at "$" and invalid settings at their JSON path.
const affectsNativeMcp = (path: string) =>
  path === "$" || /^\$\.(mcp|policies)(?:$|\.|\[)/.test(path);

// Heartbeats arrive every 10-15 seconds; longer silence means stuck, not idle.
const SILENT_STREAM_TIMEOUT = "45 seconds";
const SUBSCRIPTION_TIMEOUT = "10 seconds";
const INVENTORY_TIMEOUT = "5 seconds";

const decodeEvent = Schema.decodeUnknownResult(Schema.fromJsonString(OpenCodeEvent));
const decodeEventValue = Schema.decodeUnknownResult(OpenCodeEvent);
const decodeCompactionFrame = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        type: Schema.Literals(["session.compaction.started", "session.compaction.ended"]),
        data: Schema.Record(Schema.String, Schema.Unknown),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

/** Live compactions lack `recent` for the reason `fillCompactionRecents` gives. */
const decodeCompactionEvent = (text: string) =>
  Result.flatMap(decodeCompactionFrame(text), (frame) =>
    decodeEventValue({ ...frame, data: { recent: "", ...frame.data } }),
  );
const decodeEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Unknown),
      type: Schema.String,
      data: Schema.optional(Schema.Struct({ sessionID: Schema.optional(Schema.String) })),
    }),
  ),
);
const decodeEventId = Schema.decodeUnknownOption(Event.ID);

// Rejected stream frames can be frequent when the server introduces new event types.
const undecodable = Effect.fnUntraced(function* (data: string) {
  const envelope = decodeEnvelope(data);
  const type = envelope._tag === "Some" ? envelope.value.type.slice(0, 80) : "<unreadable>";
  const sessionID = envelope._tag === "Some" ? envelope.value.data?.sessionID : undefined;
  if (isExecutionEnd(type) && sessionID !== undefined) {
    yield* Effect.logWarning(
      "Ended an OpenCode execution from an event this build cannot decode.",
      {
        type,
      },
    );
    return Result.succeed<OpenCode2StreamEvent>({
      type: "unreadable.execution.ended",
      executionType: type,
      sessionID,
      eventID:
        envelope._tag === "Some"
          ? Option.getOrUndefined(decodeEventId(envelope.value.id))
          : undefined,
    });
  }
  if (type === "session.execution.started" && sessionID !== undefined) {
    yield* Effect.logDebug("Read an OpenCode execution start this build cannot decode.");
    return Result.succeed<OpenCode2StreamEvent>({
      type: "unreadable.execution.started",
      sessionID,
    });
  }
  yield* Effect.logDebug("Skipped an OpenCode event this build cannot decode.", { type });
  return Result.failVoid;
});

const readEvents = HttpClient.HttpClient.pipe(
  // Recovery subscribes before reading history, so its stream may never be consumed.
  Effect.flatMap((client) =>
    HttpClient.withScope(client).get("/api/event", {
      headers: { accept: "text/event-stream" },
    }),
  ),
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.map((response) =>
    response.stream.pipe(
      Stream.timeoutOrElse({
        duration: SILENT_STREAM_TIMEOUT,
        orElse: () => Stream.fail(new OpenCode2SilentStreamError()),
      }),
      Stream.decodeText,
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.filterMapEffect((frame) => {
        const decoded = Result.orElse(decodeEvent(frame.data), () =>
          decodeCompactionEvent(frame.data),
        );
        return Result.isSuccess(decoded)
          ? Effect.succeed(Result.succeed<OpenCode2StreamEvent>(decoded.success))
          : undecodable(frame.data);
      }),
    ),
  ),
);

// OpenCode requires UTF-8 Basic credentials; HttpClientRequest.basicAuth uses Latin-1.
const basicAuthorization = (password: string | Redacted.Redacted) => {
  const plain = Redacted.isRedacted(password) ? Redacted.value(password) : password;
  return `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${plain}`, "utf8").toString("base64")}`;
};

const MESSAGE_LIST_URL = /\/api\/session\/[^/?#]+\/message(?:[?#]|$)/;
const MESSAGE_GET_URL = /\/api\/session\/[^/?#]+\/message\/[^/?#]+(?:[?#]|$)/;

/** Reads only the page's shape; each message stays opaque for the real schema to judge. */
const MessagePage = Schema.fromJsonString(
  Schema.StructWithRest(Schema.Struct({ data: Schema.Array(Schema.Unknown) }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);
const decodePage = Schema.decodeUnknownOption(MessagePage);
const encodePage = Schema.encodeSync(MessagePage);
const MessageEnvelope = Schema.fromJsonString(
  Schema.StructWithRest(Schema.Struct({ data: Schema.Unknown }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);
const decodeMessage = Schema.decodeUnknownOption(MessageEnvelope);
const encodeMessage = Schema.encodeSync(MessageEnvelope);

const CompactionWithRecent = Schema.Struct({
  type: Schema.Literal("compaction"),
  status: Schema.Literals(["running", "completed"]),
  metadata: Schema.optionalKey(Schema.Unknown),
});
const isCompactionWithRecent = Schema.is(CompactionWithRecent);
const isLegacyMetadata = Schema.is(Schema.Struct({ recent: Schema.String }));

const fillCompactionRecent = (message: unknown) =>
  isCompactionWithRecent(message) && !("recent" in message)
    ? { ...message, recent: isLegacyMetadata(message.metadata) ? message.metadata.recent : "" }
    : message;

const fillCompactionBody = (text: string, list: boolean): string | undefined => {
  // Valid JSON may spell the type with escapes, so only skip decoding when it can't.
  if (!text.includes('"compaction"') && !text.includes("\\u")) return undefined;
  if (list) {
    const page = decodePage(text);
    if (Option.isNone(page)) return undefined;
    let changed = false;
    const data = page.value.data.map((message) => {
      const next = fillCompactionRecent(message);
      if (next !== message) changed = true;
      return next;
    });
    return changed ? encodePage({ ...page.value, data }) : undefined;
  }
  const envelope = decodeMessage(text);
  if (Option.isNone(envelope)) return undefined;
  const data = fillCompactionRecent(envelope.value.data);
  return data !== envelope.value.data ? encodeMessage({ ...envelope.value, data }) : undefined;
};

/**
 * OpenCode 2.1 dropped a compaction's `recent`, which the bundled 2.0.28 schema requires.
 * Migrated pre-2.1 compactions keep it under `metadata.recent`; native 2.1 ones have none.
 * T3 never reads it, so fill the gap; every other field still validates downstream.
 */
const fillCompactionRecents = HttpClient.transformResponse(
  Effect.fnUntraced(function* (
    pending: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
  ) {
    const response = yield* pending;
    const { request } = response;
    const list = MESSAGE_LIST_URL.test(request.url);
    if (
      request.method !== "GET" ||
      response.status !== 200 ||
      (!list && !MESSAGE_GET_URL.test(request.url))
    ) {
      return response;
    }
    const text = yield* response.text;
    const filled = fillCompactionBody(text, list);
    // The response caches its body, so the untouched one still decodes downstream.
    if (filled === undefined) return response;
    // The filled body is longer than the one the server measured.
    const { "content-length": _, ...headers } = response.headers;
    return HttpClientResponse.fromWeb(
      request,
      new Response(filled, { status: response.status, headers }),
    );
  }),
);

/** @public */
export const make: Effect.Effect<OpenCode2Client["Service"], never, HttpClient.HttpClient> =
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const paths = yield* Path.Path.pipe(Effect.provide(Path.layer));
    return OpenCode2Client.of({
      connect: Effect.fn("OpenCode2Client.connect")(function ({ baseUrl, password }) {
        const authenticated = HttpClient.mapRequest(
          httpClient,
          HttpClientRequest.setHeader("Authorization", basicAuthorization(password)),
        );
        const authenticatedAtBase = HttpClient.mapRequest(
          authenticated,
          HttpClientRequest.prependUrl(baseUrl),
        );
        return OpenCode.make({ baseUrl }).pipe(
          Effect.provideService(HttpClient.HttpClient, fillCompactionRecents(authenticated)),
          Effect.map((client) => ({
            client,
            nativeMcpSnapshot: Effect.fn("OpenCode2Client.nativeMcpSnapshot")(
              function* (directory: string) {
                const get = (path: string) =>
                  authenticatedAtBase
                    .get(`/api/${path}`, {
                      urlParams: { "location[directory]": directory },
                    })
                    .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
                const { entries, statuses } = yield* Effect.all(
                  {
                    entries: get("config").pipe(
                      Effect.flatMap(HttpClientResponse.schemaBodyJson(ConfigEntries)),
                    ),
                    statuses: get("mcp").pipe(
                      Effect.flatMap(HttpClientResponse.schemaBodyJson(McpStatuses)),
                    ),
                  },
                  { concurrency: 2 },
                );
                const servers = new Map<string, NativeLocalMcp | undefined>();
                for (const entry of entries) {
                  if (entry.type !== "document") continue;
                  if (entry.experimental?.diagnostics?.some(({ path }) => affectsNativeMcp(path))) {
                    yield* Effect.logDebug(
                      "OpenCode reported invalid configuration affecting native MCP.",
                    );
                    return undefined;
                  }
                  // A higher-priority document replaces the whole entry, even if it's not usable.
                  for (const [name, server] of Object.entries(entry.info.mcp?.servers ?? {})) {
                    servers.set(name, Option.getOrUndefined(decodeNativeLocalMcp(server)));
                  }
                }
                const launchByName = new Map<string, NativeMcpLaunchSummary>();
                for (const { name, launch } of statuses.data) {
                  if (launch === undefined) continue;
                  const decoded = decodeNativeMcpLaunch(launch);
                  if (Option.isSome(decoded)) launchByName.set(name, decoded.value);
                }
                return {
                  servers,
                  statusByName: new Map(
                    statuses.data.map(({ name, status }) => [name, status.status]),
                  ),
                  launchByName,
                } satisfies NativeMcpSnapshot;
              },
              Effect.timeout(INVENTORY_TIMEOUT),
              Effect.catchCause((cause) =>
                Effect.logDebug("Could not read OpenCode native MCP configuration or status.").pipe(
                  Effect.annotateLogs({ errorTag: causeErrorTag(cause) }),
                  Effect.as(undefined),
                ),
              ),
            ),
            nativeMcpMatches: Effect.fn("OpenCode2Client.nativeMcpMatches")(
              function* (input: {
                readonly server: string;
                readonly directory: string;
                readonly config: Mcp.ServerConfig;
              }) {
                // Reject empty and dot-segment names before URL resolution so path traversal is impossible.
                if (input.server === "" || input.server === "." || input.server === "..") {
                  return "unmatched" as const;
                }
                const config = yield* encodeMcpServerConfig(input.config);
                const request = yield* HttpClientRequest.post(
                  `/api/experimental/mcp/${encodeURIComponent(input.server)}/matches`,
                  { urlParams: { "location[directory]": input.directory } },
                ).pipe(HttpClientRequest.bodyJson({ config }));
                const response = yield* authenticatedAtBase.execute(request);
                if (response.status === 404 || response.status === 405) {
                  return "unsupported" as const;
                }
                const ok = yield* HttpClientResponse.filterStatusOk(response);
                const { data } = yield* HttpClientResponse.schemaBodyJson(McpMatchesResponse)(ok);
                return data.matches ? ("matched" as const) : ("unmatched" as const);
              },
              Effect.timeout(INVENTORY_TIMEOUT),
              Effect.catchCause((cause) =>
                Effect.logDebug("Could not verify OpenCode native MCP launch identity.").pipe(
                  Effect.annotateLogs({ errorTag: causeErrorTag(cause) }),
                  Effect.as("error" as const),
                ),
              ),
            ),
            usageLimits: (directory) =>
              readServerUsageLimits(directory).pipe(
                Effect.provideService(HttpClient.HttpClient, authenticatedAtBase),
              ),
            shellJobs: Effect.fn("OpenCode2Client.shellJobs")(function (sessionID: string) {
              return authenticated
                .get(`${baseUrl}/api/experimental/job`, {
                  urlParams: { sessionID, kind: "shell", descendants: "true" },
                })
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(ShellJobs)),
                );
            }),
            runningScripts: Effect.fn("OpenCode2Client.runningScripts")(function (
              sessionID: string,
            ) {
              return authenticated
                .get(`${baseUrl}/api/experimental/job`, {
                  urlParams: { sessionID, kind: "codemode", status: "running" },
                })
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(ScriptJobs)),
                );
            }),
            cancelScript: Effect.fn("OpenCode2Client.cancelScript")(function (id: string) {
              return authenticated
                .post(`${baseUrl}/api/experimental/job/${encodeURIComponent(id)}/cancel`)
                .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.asVoid);
            }),
            imageJobs: (sessionID: string) =>
              authenticated
                .get(`${baseUrl}/api/experimental/job`, {
                  urlParams: { sessionID, kind: "image" },
                })
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap((response) => response.json),
                  Effect.flatMap(decodeJobs),
                  Effect.map((page) =>
                    page.data.flatMap((item) => {
                      const job = decodeImageJob(item);
                      return Option.isSome(job) && job.value.sessionID === sessionID
                        ? [job.value]
                        : [];
                    }),
                  ),
                  Effect.mapError((cause) => new OpenCode2ImageError({ cause })),
                ),
            readImage: Effect.fn("OpenCode2Client.readImage")(
              function* (path: string, directory: string) {
                const mime = imagePreviewMime(paths.extname(path));
                if (mime === undefined)
                  return yield* new OpenCode2ImageError({ cause: "Unsupported image format" });
                const relative = paths.relative(directory, path);
                // OpenCode confines reads to the requested location, including its own temp images.
                const outside =
                  relative === ".." ||
                  relative.startsWith(`..${paths.sep}`) ||
                  paths.isAbsolute(relative);
                const location = outside ? paths.dirname(path) : directory;
                const file = outside ? paths.basename(path) : relative;
                const response = yield* authenticated
                  .get(`${baseUrl}/api/fs/read/${encodeURIComponent(file)}`, {
                    urlParams: { "location[directory]": location },
                  })
                  .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
                const bytes = yield* response.arrayBuffer;
                if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                  return yield* new OpenCode2ImageError({ cause: "Image exceeds preview limit" });
                return {
                  uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
                  mime,
                };
              },
              Effect.timeout("10 seconds"),
              Effect.mapError((cause) => new OpenCode2ImageError({ cause })),
            ),
            events: readEvents.pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.mapRequest(authenticated, HttpClientRequest.prependUrl(baseUrl)).pipe(
                  HttpClient.timeout(SUBSCRIPTION_TIMEOUT),
                ),
              ),
            ),
          })),
        );
      }),
    });
  });

export const layer = Layer.effect(OpenCode2Client, make);

/** Send input only initially; cursor pages must omit order or OpenCode rejects them. */
export const paginate = <Input extends { readonly cursor?: unknown }, Item, E, R>(
  input: Input,
  list: (
    input: Input,
  ) => Effect.Effect<
    { readonly data: ReadonlyArray<Item>; readonly cursor: { readonly next?: Input["cursor"] } },
    E,
    R
  >,
): Stream.Stream<Item, E, R> =>
  Stream.paginate(input, (request) =>
    list(request).pipe(
      Effect.map(
        (page) =>
          [
            page.data,
            page.data.length === 0 || page.cursor.next === undefined
              ? Option.none()
              : Option.some({ ...request, order: undefined, cursor: page.cursor.next }),
          ] as const,
      ),
    ),
  );
