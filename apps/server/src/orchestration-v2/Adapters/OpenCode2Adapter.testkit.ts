import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderReplayEntry,
  type ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";

import * as OpenCode2Client from "@t3tools/provider-opencode/server/v2/OpenCode2Client";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { canReadThreadAttachment, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { ProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import type { OrchestratorV2ProviderReplayHarness } from "../../../testkit/ProviderReplayHarness.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { OPENCODE_PROVIDER } from "@t3tools/provider-opencode/testing";
import {
  OpenCodeReplayController,
  OpenCodeReplayTranscriptDecodeError,
} from "./OpenCodeAdapter.testkit.ts";
import * as OpenCode2Adapter from "@t3tools/provider-opencode/server/v2/adapter";

export const OPENCODE2_HTTP_PROTOCOL = "opencode2-http.sse" as const;
const BASE_URL = "http://opencode2.replay";
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const OpenCode2ReplayTranscript = Schema.Struct({
  provider: Schema.Literal(OPENCODE_PROVIDER),
  protocol: Schema.Literal(OPENCODE2_HTTP_PROTOCOL),
  version: Schema.String,
  scenario: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});
type OpenCode2ReplayTranscript = typeof OpenCode2ReplayTranscript.Type;
const decodeOpenCode2ReplayTranscript = Schema.decodeUnknownEffect(OpenCode2ReplayTranscript);

type NativeMcpReplay = (
  resource: "config" | "mcp",
  directory: string | null,
) => Response | Promise<Response>;

type NativeMcpMatchesReplay = (input: {
  readonly server: string;
  readonly rawServer: string;
  readonly directory: string | null;
  readonly config: unknown;
}) => Response | Promise<Response>;

const operationOf = (
  method: string,
  path: string,
  query: Record<string, unknown>,
  body: unknown,
) => {
  if (method === "GET" && path === "/api/experimental/job" && query.kind === "image")
    return { type: "imageJobs", input: query };
  if (method === "GET" && path.startsWith("/api/fs/read/"))
    return { type: "image.read", input: { path, ...query } };
  const rpc = /^\/api\/rpc\/([^/]+)\/([^/]+)$/.exec(path);
  if (method === "POST" && rpc !== null)
    return {
      type: "rpc.call",
      input: { rpcID: rpc[1], method: rpc[2], ...query, ...(body as object) },
    };
  if (method === "GET" && path === "/api/experimental/job")
    return { type: "job.list", input: query };
  const cancelJob = /^\/api\/experimental\/job\/([^/]+)\/cancel$/.exec(path);
  if (method === "POST" && cancelJob !== null)
    return { type: "job.cancel", input: { id: decodeURIComponent(cancelJob[1]!) } };
  const shell = /^\/api\/shell(?:\/([^/]+)(\/output)?)?$/.exec(path);
  if (shell !== null) {
    const input = { ...(shell[1] === undefined ? {} : { id: shell[1] }), ...query };
    return {
      type: `shell.${method === "DELETE" ? "remove" : shell[2] ? "output" : shell[1] ? "get" : "list"}`,
      input,
    };
  }
  const session = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(path);
  if (method === "GET" && path === "/api/event") return { type: "event.subscribe" };
  if (method === "GET" && path === "/api/model") return { type: "model.list", input: query };
  if (method === "GET" && path === "/api/agent") return { type: "agent.list", input: query };
  if (method === "POST" && path === "/api/session") return { type: "session.create", input: body };
  if (method === "GET" && path === "/api/session/active") return { type: "session.active" };
  if (method === "GET" && path === "/api/command") return { type: "command.list", input: query };
  if (method === "GET" && path === "/api/mcp") return { type: "mcp.list", input: query };
  const connectMcp = /^\/api\/experimental\/mcp\/([^/]+)\/connect$/.exec(path);
  if (method === "POST" && connectMcp !== null) {
    return { type: "mcp.connect", input: { server: connectMcp[1], ...query } };
  }
  const mcp = /^\/api\/experimental\/mcp\/([^/]+)$/.exec(path);
  if (mcp !== null && method === "PUT") {
    return { type: "mcp.add", input: { server: mcp[1], ...query, ...(body as object) } };
  }
  if (mcp !== null && method === "DELETE") {
    return { type: "mcp.remove", input: { server: mcp[1], ...query } };
  }
  const entry = /^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/([^/]+)$/.exec(
    path,
  );
  if (entry !== null && method === "PUT") {
    return {
      type: "session.instructions.entry.put",
      input: { sessionID: entry[1], key: entry[2], ...(body as object) },
    };
  }
  if (method === "GET" && path === "/api/skill") return { type: "skill.list", input: query };
  if (session !== null) {
    const [, sessionID, rest = ""] = session;
    // The client sends absent optional fields as `null`; recordings omit them.
    const fields = Object.entries((body ?? {}) as Record<string, unknown>).filter(
      ([, value]) => value !== null,
    );
    const input = { sessionID, ...query, ...Object.fromEntries(fields) };
    if (method === "GET" && rest === "") return { type: "session.get", input };
    if (method === "DELETE" && rest === "") return { type: "session.remove", input };
    if (method === "PATCH" && rest === "") return { type: "session.update", input };
    if (method === "POST" && rest === "/prompt") return { type: "session.prompt", input };
    if (method === "POST" && rest === "/background") return { type: "session.background", input };
    if (method === "POST" && rest === "/command") return { type: "session.command", input };
    if (method === "POST" && rest === "/compact") return { type: "session.compact", input };
    if (method === "POST" && rest === "/interrupt") return { type: "session.interrupt", input };
    if (method === "POST" && rest === "/model") return { type: "session.switchModel", input };
    if (method === "POST" && rest === "/agent") return { type: "session.switchAgent", input };
    if (method === "POST" && rest === "/move") return { type: "session.move", input };
    if (method === "POST" && rest === "/synthetic") return { type: "session.synthetic", input };
    if (method === "POST" && rest === "/fork") return { type: "session.fork", input };
    if (method === "POST" && rest === "/revert/stage") {
      return { type: "session.revert.stage", input };
    }
    if (method === "POST" && rest === "/revert/commit") {
      return { type: "session.revert.commit", input };
    }
    if (method === "DELETE" && rest === "/revert") return { type: "session.revert.clear", input };
    if (method === "GET" && rest === "/inbox") return { type: "session.inbox.list", input };
    const inbox = /^\/inbox\/([^/]+)$/.exec(rest);
    if (method === "DELETE" && inbox !== null) {
      const inboxID = decodeURIComponent(inbox[1] ?? "");
      return { type: "session.inbox.cancel", input: { ...input, inboxID } };
    }
    if (method === "GET" && rest === "/message") return { type: "message.list", input };
    const message = /^\/message\/([^/]+)$/.exec(rest);
    if (method === "GET" && message !== null) {
      const messageID = decodeURIComponent(message[1] ?? "");
      return { type: "session.message.get", input: { ...input, messageID } };
    }
    if (method === "GET" && rest === "/permission") return { type: "permission.list", input };
    if (method === "GET" && rest === "/form") return { type: "session.form.list", input };
    const form = /^\/form\/([^/]+)(\/reply)?$/.exec(rest);
    if (form !== null) {
      const formInput = { ...input, formID: form[1] };
      if (method === "POST" && form[2] !== undefined) {
        return { type: "session.form.reply", input: formInput };
      }
      if (method === "DELETE") return { type: "session.form.cancel", input: formInput };
    }
    const permission = /^\/permission\/([^/]+)\/reply$/.exec(rest);
    if (method === "POST" && permission !== null) {
      return { type: "permission.reply", input: { ...input, requestID: permission[1] } };
    }
  }
  return { type: `${method} ${path}`, input: { ...query, body } };
};

const replayHttpClient = (
  controller: OpenCodeReplayController,
  replayGate: ProviderReplayGate | undefined,
  onPrompt: ((input: unknown) => void) | undefined,
  beforeResponse: ((path: string) => Effect.Effect<void>) | undefined,
  onMcpAdd: ((input: unknown) => void) | undefined,
  nativeMcp: NativeMcpReplay | undefined,
  nativeMcpMatches: NativeMcpMatchesReplay | undefined,
) => {
  let subscription = new AbortController();
  return HttpClient.make((request, url) =>
    Effect.tryPromise({
      try: async () => {
        if (nativeMcp !== undefined && request.method === "GET") {
          const directory = url.searchParams.get("location[directory]");
          if (url.pathname === "/api/config") return nativeMcp("config", directory);
          // The native inventory and an explicit runtime registration check share this endpoint.
          if (url.pathname === "/api/mcp" && !controller.expectsOperation("mcp.list"))
            return nativeMcp("mcp", directory);
        }
        const matchMcp = /^\/api\/experimental\/mcp\/([^/]+)\/matches$/.exec(url.pathname);
        if (nativeMcpMatches !== undefined && request.method === "POST" && matchMcp !== null) {
          const raw =
            request.body._tag === "Uint8Array"
              ? new TextDecoder().decode(request.body.body)
              : undefined;
          const body = raw === undefined ? undefined : decodeJson(raw);
          const config =
            typeof body === "object" && body !== null && "config" in body
              ? Reflect.get(body, "config")
              : undefined;
          return nativeMcpMatches({
            server: decodeURIComponent(matchMcp[1]!),
            rawServer: matchMcp[1]!,
            directory: url.searchParams.get("location[directory]"),
            config,
          });
        }
        if (controller.exited && controller.finished) {
          throw new Error("The replayed OpenCode server has exited.");
        }
        const raw =
          request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : undefined;
        const query = UrlParams.toRecord(UrlParams.fromInput(url.searchParams));
        const operation = operationOf(
          request.method,
          url.pathname,
          query,
          raw === undefined ? undefined : decodeJson(raw),
        );
        // HTTP streams and requests use separate connections; deliver prior recorded inbound data before matching requests.
        if (operation.type === "session.prompt") {
          await controller.untilInboundDelivered();
          onPrompt?.(operation.input);
        }
        await controller.expectOutbound(operation, {
          waitForInbound: operation.type !== "event.subscribe",
        });
        if (operation.type === "mcp.add") onMcpAdd?.(operation.input);
        if (operation.type === "event.subscribe") {
          controller.exited = false;
          // A failed reconnect's stream goes unread, but would still take the next recorded event.
          subscription.abort();
          subscription = new AbortController();
          const encoder = new TextEncoder();
          const events = controller.events(subscription.signal, replayGate?.beforeEmit);
          const frames = events[Symbol.asyncIterator]();
          const body = new ReadableStream<Uint8Array>({
            async pull(stream) {
              const next = await frames.next();
              if (next.done === true) stream.close();
              else stream.enqueue(encoder.encode(`data: ${encodeJson(next.value)}\n\n`));
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        // Recorded responses are the raw HTTP bodies; `null` is an empty 204.
        const body = await controller.response(operation.type);
        if (typeof body === "object" && body !== null && "imageBase64" in body) {
          return new Response(Buffer.from(String(body.imageBase64), "base64"), {
            headers: { "content-type": "image/png" },
          });
        }
        if (body === "<hang>") return new Promise<Response>(() => {});
        if (body === "<drop>") throw new Error("The replayed OpenCode connection dropped.");
        if (body === "<reset>" || body === "<refused>") {
          throw Object.assign(new Error("The replayed OpenCode connection failed."), {
            code: body === "<reset>" ? "ECONNRESET" : "ECONNREFUSED",
          });
        }
        if (body === "<cut>") {
          const stalled = Object.assign(new Error("The replayed OpenCode reply stalled."), {
            code: "UND_ERR_BODY_TIMEOUT",
          });
          return new Response(
            new ReadableStream({ pull: (stream) => stream.error(stalled) }, { highWaterMark: 0 }),
            { headers: { "content-type": "application/json" } },
          );
        }
        if (typeof body === "object" && body !== null && "status" in body && "body" in body) {
          return new Response(encodeJson(body.body), {
            status: Number(body.status),
            headers: { "content-type": "application/json" },
          });
        }
        return body === null
          ? new Response(null, { status: 204 })
          : new Response(encodeJson(body), { headers: { "content-type": "application/json" } });
      },
      catch: (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause }),
        }),
    }).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      Effect.tap(() => beforeResponse?.(url.pathname) ?? Effect.void),
      Effect.tapError(() => beforeResponse?.(url.pathname) ?? Effect.void),
    ),
  );
};

export const replayServer = (
  transcript: ProviderReplayTranscript,
  options?: {
    readonly external?: boolean;
    readonly mcpReachable?: boolean;
    readonly processExit?: Effect.Effect<void>;
    readonly beforeResponse?: (path: string) => Effect.Effect<void>;
    readonly onPrompt?: (input: unknown) => void;
    readonly onMcpAdd?: (input: unknown) => void;
    readonly nativeMcp?: NativeMcpReplay;
    readonly nativeMcpMatches?: NativeMcpMatchesReplay;
    readonly launchEnvironment?: NodeJS.ProcessEnv;
    readonly replayGate?: ProviderReplayGate;
    readonly borrowers?: { current: number };
  },
) =>
  Effect.gen(function* () {
    const controller = new OpenCodeReplayController(transcript);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        options?.replayGate?.releaseAll();
        controller.assertComplete();
      }),
    );
    const opencode = yield* OpenCode2Client.make.pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        replayHttpClient(
          controller,
          options?.replayGate,
          options?.onPrompt,
          options?.beforeResponse,
          options?.onMcpAdd,
          options?.nativeMcp,
          options?.nativeMcpMatches,
        ),
      ),
    );
    const environment = options?.launchEnvironment ?? (yield* HostProcess.Environment);
    const connection = {
      ...(yield* opencode.connect({ baseUrl: BASE_URL, password: "replay" })),
      url: BASE_URL,
      version: transcript.version,
      external: options?.external ?? false,
      environment: {},
      executorLaunchEnvironment:
        options?.external === true
          ? undefined
          : OpenCode2Server.executorLaunchEnvironment(environment),
      mcpReachable: Effect.succeed(options?.mcpReachable ?? options?.external !== true),
    };
    const lend = () => {
      const exits = controller.exits;
      const exited = Effect.suspend(() => (controller.exits > exits ? Effect.void : Effect.never));
      return {
        ...connection,
        ...(options?.external ? {} : { processExit: options?.processExit ?? exited }),
      };
    };
    const borrowers = options?.borrowers;
    return OpenCode2Server.OpenCode2Server.of({
      withConnection: (use) =>
        borrowers === undefined
          ? Effect.suspend(() => use(lend()))
          : Effect.acquireUseRelease(
              Effect.sync(() => {
                borrowers.current += 1;
              }),
              () => use(lend()),
              () =>
                Effect.sync(() => {
                  borrowers.current -= 1;
                }),
            ),
      forget: Effect.void,
      closeIdle: Effect.void,
      isRunning: Effect.succeed(true),
      connections: Stream.never,
    });
  });

const makeReplayAdapter = (
  transcript: ProviderReplayTranscript,
  options?: {
    readonly external?: boolean;
    readonly mcpReachable?: boolean;
    readonly processExit?: Effect.Effect<void>;
    readonly beforeResponse?: (path: string) => Effect.Effect<void>;
    readonly onPrompt?: (input: unknown) => void;
    readonly onMcpAdd?: (input: unknown) => void;
    readonly nativeMcp?: NativeMcpReplay;
    readonly nativeMcpMatches?: NativeMcpMatchesReplay;
    readonly launchEnvironment?: NodeJS.ProcessEnv;
    readonly replayGate?: ProviderReplayGate;
    readonly borrowers?: { current: number };
    readonly anthropicPromptCacheTtl?: "auto" | "5m" | "1h";
  },
) =>
  Effect.gen(function* () {
    const server = yield* replayServer(transcript, options);
    return yield* OpenCode2Adapter.make(ProviderInstanceId.make("opencode"), {
      anthropicPromptCacheTtl: options?.anthropicPromptCacheTtl ?? "auto",
    }).pipe(Effect.provideService(OpenCode2Server.OpenCode2Server, server));
  });

const layerReplayHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerReplayHostWithAttachments = (
  attachmentsDir: string,
  resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>,
) =>
  Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      return ProviderHost.ProviderHost.of({
        ...host,
        paths: { ...host.paths, attachmentsDir },
        resolveAttachmentPath: (attachment) =>
          resolveAttachmentPath({ attachmentsDir, attachment }),
        canReadThreadAttachment: canReadThreadAttachment(
          yield* FileSystem.FileSystem,
          attachmentsDir,
        ),
        ...(resolveExtractedTextPath === undefined ? {} : { resolveExtractedTextPath }),
      });
    }),
  ).pipe(Layer.provide(layerReplayHost));

function layerRegistry(
  transcript: OpenCode2ReplayTranscript,
  options?: { readonly replayGate?: ProviderReplayGate },
) {
  return Layer.unwrap(
    makeReplayAdapter(transcript, { external: true, ...options }).pipe(
      Effect.map((adapter) => ProviderAdapterRegistry.layerFromAdapters([adapter])),
    ),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerReplayHost, IdAllocator.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
}

export const openCode2ReplayAdapter = (
  entries: ReadonlyArray<ProviderReplayEntry>,
  options?: {
    readonly external?: boolean;
    readonly mcpReachable?: boolean;
    readonly processExit?: Effect.Effect<void>;
    readonly beforeResponse?: (path: string) => Effect.Effect<void>;
    readonly version?: string;
    readonly onPrompt?: (input: unknown) => void;
    readonly onMcpAdd?: (input: unknown) => void;
    readonly nativeMcp?: NativeMcpReplay;
    readonly nativeMcpMatches?: NativeMcpMatchesReplay;
    readonly hostEnvironment?: NodeJS.ProcessEnv;
    readonly launchEnvironment?: NodeJS.ProcessEnv;
    readonly borrowers?: { current: number };
    readonly replayGate?: ProviderReplayGate;
    readonly attachmentsDir?: string;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    readonly fileSystem?: FileSystem.FileSystem;
    readonly anthropicPromptCacheTtl?: "auto" | "5m" | "1h";
  },
) =>
  Effect.gen(function* () {
    const fileSystem = options?.fileSystem ?? (yield* FileSystem.FileSystem);
    return yield* makeReplayAdapter(
      {
        provider: OPENCODE_PROVIDER,
        protocol: OPENCODE2_HTTP_PROTOCOL,
        version: options?.version ?? "2.0.18",
        scenario: "opencode2_adapter",
        entries,
      },
      options,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.Environment, options?.hostEnvironment ?? {}),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        options?.attachmentsDir === undefined
          ? layerReplayHost
          : layerReplayHostWithAttachments(
              options.attachmentsDir,
              options.resolveExtractedTextPath,
            ),
        IdAllocator.layer,
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );

/** Opens the one session the fork's runtime-level tests drive. */
export const openCode2ReplayRuntime = (
  entries: ReadonlyArray<ProviderReplayEntry>,
  options?: Parameters<typeof openCode2ReplayAdapter>[1],
) =>
  Effect.flatMap(openCode2ReplayAdapter(entries, options), (adapter) =>
    adapter.openSession({
      threadId: ThreadId.make("thread:opencode2-adapter"),
      providerSessionId: ProviderSessionId.make("provider-session:opencode2-adapter"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("opencode"),
        model: "opencode/big-pickle",
      },
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/work/opencode2",
      },
    }),
  );

export const OpenCode2OrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  OpenCode2ReplayTranscript,
  OpenCodeReplayTranscriptDecodeError | Effect.Error<ReturnType<typeof replayServer>>
> = {
  driver: OPENCODE_PROVIDER,
  decodeTranscript: (transcript: ProviderReplayTranscript) =>
    decodeOpenCode2ReplayTranscript(transcript).pipe(
      Effect.mapError(
        (cause) =>
          new OpenCodeReplayTranscriptDecodeError({
            driver: transcript.provider,
            protocol: transcript.protocol,
            scenario: transcript.scenario,
            cause,
          }),
      ),
    ),
  makeProviderAdapterRegistryLayer: layerRegistry,
};
