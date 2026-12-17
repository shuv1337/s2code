import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";

const MAX_STDIN_BYTES = 16 * 1024;
const MAX_QUERY_BYTES = 1024;
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_BACKEND_MESSAGE_CHARS = 500;
const DEFAULT_TIMEOUT = Duration.seconds(10);
export const SEARCH_LIMIT = { min: 1, max: 20, default: 10 } as const;
export const VIEW_LIMIT = { min: 1, max: 50, default: 20 } as const;
export const VIEW_MAX_CHARS = 500_000;
const CONVERSATION_ID = /^(local|central):[^\s]+$/;

export const SessionRecallErrorCode = Schema.Literals([
  "unredacted_local_index",
  "unredacted_central_index",
  "corpus_mismatch",
  "scope_denied",
  "not_found",
  "invalid_request",
  "backend_unavailable",
  "timeout",
]);
export type SessionRecallErrorCode = typeof SessionRecallErrorCode.Type;

const defaultMessages: Record<SessionRecallErrorCode, string> = {
  unredacted_local_index:
    "The local session index has not been migrated to the redacted format yet.",
  unredacted_central_index:
    "The central session index has not been migrated to the redacted format yet.",
  corpus_mismatch: "The conversation belongs to a different session index.",
  scope_denied: "The session is outside the allowed scope.",
  not_found: "The session was not found.",
  invalid_request: "sess-recall rejected the request.",
  backend_unavailable: "Session history search is unavailable on this machine.",
  timeout: "sess-recall did not answer in time.",
};

export class SessionRecallError extends Schema.TaggedError<SessionRecallError>()(
  "SessionRecallError",
  {
    code: SessionRecallErrorCode,
    /** Bounded text safe to show an agent; never stderr or the binary's path. */
    reason: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason ?? defaultMessages[this.code];
  }
}

const SessionRecallScope = Schema.Literals(["project", "all"]);
const SessionRecallCorpus = Schema.Literals(["local", "central"]);
const optionalText = Schema.optional(Schema.NullOr(Schema.String));

export const SessionRecallSearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_QUERY_BYTES)),
  scope: Schema.optional(SessionRecallScope),
  projectPath: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  host: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  agent: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  since: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  until: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  limit: Schema.optional(Schema.Int),
  offset: Schema.optional(Schema.Int),
  mode: Schema.optional(Schema.Literals(["lexical", "hybrid"])),
  noGroup: Schema.optional(Schema.Boolean),
});
export type SessionRecallSearchInput = typeof SessionRecallSearchInput.Type;

export const SessionRecallViewInput = Schema.Struct({
  conversationId: Schema.String.check(Schema.isMaxLength(1024)),
  corpus: Schema.optional(SessionRecallCorpus),
  scope: Schema.optional(SessionRecallScope),
  projectPath: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  offset: Schema.optional(Schema.Int),
  limit: Schema.optional(Schema.Int),
  maxChars: Schema.optional(Schema.Int),
});
export type SessionRecallViewInput = typeof SessionRecallViewInput.Type;

export const SessionRecallThreadRef = Schema.Struct({
  threadId: Schema.String,
  conversationId: optionalText,
  rootThreadId: optionalText,
  parentThreadId: optionalText,
  relationship: optionalText,
});

const ProviderLink = Schema.Struct({ agent: Schema.String, externalId: Schema.String });

// Struct decoding drops unknown keys, so a stray `sourcePath` never reaches an agent.
export const SessionRecallSearchHit = Schema.Struct({
  conversationId: Schema.String,
  host: Schema.String,
  agent: Schema.String,
  title: optionalText,
  workspace: optionalText,
  startedAt: optionalText,
  score: Schema.Number,
  snippet: Schema.String,
  matchedAgent: optionalText,
  matchedExternalId: optionalText,
  s2code: Schema.optional(SessionRecallThreadRef),
  providerLinks: Schema.optional(Schema.Array(ProviderLink)),
});

export const SessionRecallSearchResult = Schema.Struct({
  corpus: SessionRecallCorpus,
  query: Schema.String,
  totalHits: Schema.Number,
  queryTimeMs: Schema.Number,
  truncated: Schema.Boolean,
  results: Schema.Array(SessionRecallSearchHit),
});
export type SessionRecallSearchResult = typeof SessionRecallSearchResult.Type;

export const SessionRecallViewResult = Schema.Struct({
  corpus: SessionRecallCorpus,
  conversationId: Schema.String,
  host: Schema.String,
  agent: Schema.String,
  title: optionalText,
  workspace: optionalText,
  startedAt: optionalText,
  totalMessages: Schema.Number,
  offset: Schema.Number,
  limit: Schema.Number,
  hasMore: Schema.Boolean,
  truncated: Schema.Boolean,
  s2code: Schema.optional(SessionRecallThreadRef),
  providerLinks: Schema.optional(Schema.Array(ProviderLink)),
  messages: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      role: Schema.String,
      createdAt: optionalText,
      text: Schema.String,
      model: optionalText,
    }),
  ),
});
export type SessionRecallViewResult = typeof SessionRecallViewResult.Type;

const decodeSearchResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(SessionRecallSearchResult),
);
const decodeViewResult = Schema.decodeUnknownOption(Schema.fromJsonString(SessionRecallViewResult));
const decodeErrorEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({ code: Schema.String, message: Schema.optional(Schema.String) }),
    }),
  ),
);
const isErrorCode = Schema.is(SessionRecallErrorCode);
const encodeRequest = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The folders a caller may search under `scope: "project"`: its project root and checkout. */
export interface SessionRecallCaller {
  readonly projectRoots: ReadonlyArray<string>;
}

export class SessionRecallService extends Context.Service<
  SessionRecallService,
  {
    /** Whether the binary was present when the server started; tools are advertised only then. */
    readonly available: boolean;
    readonly search: (
      input: SessionRecallSearchInput,
      caller: SessionRecallCaller,
    ) => Effect.Effect<SessionRecallSearchResult, SessionRecallError>;
    readonly view: (
      input: SessionRecallViewInput,
      caller: SessionRecallCaller,
    ) => Effect.Effect<SessionRecallViewResult, SessionRecallError>;
  }
>()("t3/mcp/SessionRecallService") {}

const invalid = (reason: string) => new SessionRecallError({ code: "invalid_request", reason });

const checkInt = (
  name: string,
  value: number | undefined,
  range: { readonly min: number; readonly max?: number },
) =>
  value === undefined ||
  (Number.isInteger(value) && value >= range.min && (range.max === undefined || value <= range.max))
    ? Effect.void
    : Effect.fail(
        invalid(
          range.max === undefined
            ? `\`${name}\` must be an integer of at least ${range.min}.`
            : `\`${name}\` must be an integer from ${range.min} to ${range.max}.`,
        ),
      );

/** Options for tests; the server always runs `~/.local/bin/sess-recall`. */
export interface SessionRecallOptions {
  readonly binaryPath?: string;
  readonly timeout?: Duration.Input;
}

const make = Effect.fn("SessionRecallService.make")(function* (options: SessionRecallOptions = {}) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const binaryPath = options.binaryPath ?? path.join(home, ".local", "bin", "sess-recall");
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const available = yield* fileSystem.exists(binaryPath).pipe(Effect.orElseSucceed(() => false));

  const isWithin = (root: string, candidate: string) => {
    const relative = path.relative(path.resolve(root), candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };

  // `project` never reaches past the caller's own folders; `all` is the explicit way out.
  const resolveScope = Effect.fn("SessionRecallService.resolveScope")(function* (
    input: {
      readonly scope?: "project" | "all" | undefined;
      readonly projectPath?: string | undefined;
    },
    caller: SessionRecallCaller,
  ) {
    const scope = input.scope ?? "project";
    if (scope === "all") {
      return {
        scope,
        ...(input.projectPath === undefined ? {} : { projectPath: input.projectPath }),
      };
    }
    const [projectRoot] = caller.projectRoots;
    if (projectRoot === undefined) {
      return yield* invalid(
        'This caller has no project, so `scope: "project"` cannot be resolved. Pass `scope: "all"`.',
      );
    }
    if (input.projectPath === undefined) return { scope, projectPath: projectRoot };
    if (!path.isAbsolute(input.projectPath)) {
      return yield* invalid("`projectPath` must be an absolute path.");
    }
    const projectPath = path.resolve(input.projectPath);
    if (!caller.projectRoots.some((root) => isWithin(root, projectPath))) {
      return yield* new SessionRecallError({
        code: "scope_denied",
        reason:
          '`projectPath` is outside this thread\'s project. Pass `scope: "all"` to search other projects.',
      });
    }
    return { scope, projectPath };
  });

  const backendReason = (message: string | undefined) => {
    if (message === undefined) return undefined;
    const safe = message.replaceAll(binaryPath, "sess-recall").replaceAll(home, "~").trim();
    return safe.length === 0
      ? undefined
      : Array.from(safe).slice(0, MAX_BACKEND_MESSAGE_CHARS).join("");
  };

  const processFailure = (error: ProcessRunner.ProcessRunError) => {
    switch (error._tag) {
      case "ProcessTimeoutError":
        return new SessionRecallError({
          code: "timeout",
          reason: `sess-recall did not answer within ${Duration.toSeconds(timeout)} seconds.`,
          cause: error,
        });
      case "ProcessOutputLimitError":
        return new SessionRecallError({
          code: "backend_unavailable",
          reason: "sess-recall returned more than 1 MiB. Lower `limit` or `maxChars`.",
          cause: error,
        });
      case "ProcessSpawnError":
        return new SessionRecallError({
          code: "backend_unavailable",
          reason: "sess-recall is not installed on this machine.",
          cause: error,
        });
      default:
        return new SessionRecallError({ code: "backend_unavailable", cause: error });
    }
  };

  const invoke = Effect.fn("SessionRecallService.invoke")(function* (
    command: "search" | "view",
    request: Record<string, unknown>,
  ) {
    const stdin = yield* encodeRequest(request).pipe(
      Effect.mapError(() => invalid("The request could not be encoded.")),
    );
    if (Buffer.byteLength(stdin, "utf8") > MAX_STDIN_BYTES) {
      return yield* invalid("The request is larger than 16 KiB.");
    }
    const output = yield* runner
      .run({
        command: binaryPath,
        args: [command, "--json"],
        stdin,
        timeout,
        maxOutputBytes: MAX_STDOUT_BYTES,
        outputMode: "error",
      })
      .pipe(Effect.mapError(processFailure));
    // stderr is dropped on purpose: it can carry paths and raw index contents.
    if (output.code === 0 && !output.stdoutInvalidUtf8) return output.stdout;
    const envelope = decodeErrorEnvelope(output.stdout);
    if (output.code !== 0 && Option.isSome(envelope) && isErrorCode(envelope.value.error.code)) {
      const reason = backendReason(envelope.value.error.message);
      return yield* new SessionRecallError({
        code: envelope.value.error.code,
        ...(reason === undefined ? {} : { reason }),
      });
    }
    return yield* new SessionRecallError({ code: "backend_unavailable" });
  });

  const malformed = () =>
    new SessionRecallError({
      code: "backend_unavailable",
      reason: "sess-recall returned a response this server cannot read.",
    });

  const search = Effect.fn("SessionRecallService.search")(function* (
    input: SessionRecallSearchInput,
    caller: SessionRecallCaller,
  ) {
    const query = input.query.trim();
    if (query.length === 0) return yield* invalid("`query` must not be empty.");
    if (Buffer.byteLength(query, "utf8") > MAX_QUERY_BYTES) {
      return yield* invalid(`\`query\` must be at most ${MAX_QUERY_BYTES} UTF-8 bytes.`);
    }
    yield* checkInt("limit", input.limit, SEARCH_LIMIT);
    yield* checkInt("offset", input.offset, { min: 0 });
    const scoped = yield* resolveScope(input, caller);
    const stdout = yield* invoke("search", {
      query,
      ...scoped,
      ...(input.host === undefined ? {} : { host: input.host }),
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      ...(input.since === undefined ? {} : { since: input.since }),
      ...(input.until === undefined ? {} : { until: input.until }),
      limit: input.limit ?? SEARCH_LIMIT.default,
      offset: input.offset ?? 0,
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      ...(input.noGroup === undefined ? {} : { noGroup: input.noGroup }),
    });
    return yield* Effect.fromOption(decodeSearchResult(stdout)).pipe(Effect.mapError(malformed));
  });

  const view = Effect.fn("SessionRecallService.view")(function* (
    input: SessionRecallViewInput,
    caller: SessionRecallCaller,
  ) {
    const match = CONVERSATION_ID.exec(input.conversationId);
    if (match === null) {
      return yield* invalid(
        "`conversationId` must be a `local:<id>` or `central:<id>` value from `t3_session_search`.",
      );
    }
    const corpus = match[1] === "central" ? "central" : "local";
    if (input.corpus !== undefined && input.corpus !== corpus) {
      return yield* new SessionRecallError({
        code: "corpus_mismatch",
        reason: `\`corpus\` is "${input.corpus}" but \`conversationId\` is from "${corpus}".`,
      });
    }
    yield* checkInt("limit", input.limit, VIEW_LIMIT);
    yield* checkInt("offset", input.offset, { min: 0 });
    yield* checkInt("maxChars", input.maxChars, { min: 1, max: VIEW_MAX_CHARS });
    const scoped = yield* resolveScope(input, caller);
    const stdout = yield* invoke("view", {
      corpus,
      conversationId: input.conversationId,
      ...scoped,
      offset: input.offset ?? 0,
      limit: input.limit ?? VIEW_LIMIT.default,
      ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }),
    });
    return yield* Effect.fromOption(decodeViewResult(stdout)).pipe(Effect.mapError(malformed));
  });

  return SessionRecallService.of({ available, search, view });
});

export const layer = Layer.effect(SessionRecallService, make());

export const layerWith = (options: SessionRecallOptions) =>
  Layer.effect(SessionRecallService, make(options));
