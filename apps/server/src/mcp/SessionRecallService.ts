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
const MAX_VERIFY_STDIN_BYTES = 4096;
const MAX_QUERY_BYTES = 1024;
const MAX_STDOUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT = Duration.seconds(10);
export const SEARCH_LIMIT = { min: 1, max: 20, default: 10 } as const;
export const VIEW_LIMIT = { min: 1, max: 50, default: 20 } as const;
export const VIEW_MAX_CHARS = 500_000;
// Reject whitespace, path separators, and ASCII control bytes before spawning.
const CONVERSATION_ID = /^(local|central):[^\s/\\\x00-\x1f\x7f]+$/;
// The archive's own rules for a host and a path, checked here so a bad one never spawns.
const ARCHIVE_HOST = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ARCHIVE_PATH = /^(?:home|ext\/[A-Za-z0-9_-]+)(?:\/(?!\.{1,2}(?:\/|$))[^/\\\x00-\x1f\x7f]+)+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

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
const optionalTimestamp = Schema.optional(
  Schema.NullOr(Schema.Union([Schema.String, Schema.Number])),
);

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
  startedAt: optionalTimestamp,
  score: Schema.Number,
  snippet: Schema.String,
  matchedAgent: optionalText,
  matchedExternalId: optionalText,
  s2code: Schema.optional(Schema.NullOr(SessionRecallThreadRef)),
  providerLinks: Schema.optional(Schema.NullOr(Schema.Array(ProviderLink))),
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
  startedAt: optionalTimestamp,
  totalMessages: Schema.Number,
  offset: Schema.Number,
  limit: Schema.Number,
  hasMore: Schema.Boolean,
  truncated: Schema.Boolean,
  s2code: Schema.optional(Schema.NullOr(SessionRecallThreadRef)),
  providerLinks: Schema.optional(Schema.NullOr(Schema.Array(ProviderLink))),
  messages: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      role: Schema.String,
      createdAt: optionalTimestamp,
      text: Schema.String,
      model: optionalText,
    }),
  ),
});
export type SessionRecallViewResult = typeof SessionRecallViewResult.Type;

export interface SessionRecallVerifyInput {
  /** The machine name the archive filed the file under. */
  readonly host: string;
  /** Where the archive keeps it: `home/…` or `ext/<id>/…`. */
  readonly logicalPath: string;
  readonly sha256: string;
}

/**
 * Whether the central archive holds these exact bytes now. `indexedDigestMatch` says only that
 * search has caught up with them.
 */
export const SessionRecallVerifyResult = Schema.Struct({
  schema: Schema.Literal("sess-verify.v1"),
  corpus: Schema.Literal("central"),
  verified: Schema.Boolean,
  location: Schema.NullOr(Schema.Literals(["live", "versions"])),
  firstVerifiedAt: Schema.NullOr(Schema.String),
  indexedDigestMatch: Schema.Boolean,
  reason: Schema.NullOr(
    Schema.Literals([
      "archive_unavailable",
      "nas_guard_failed",
      "digest_or_file_missing",
      "invalid_request",
    ]),
  ),
});
export type SessionRecallVerifyResult = typeof SessionRecallVerifyResult.Type;

const decodeVerifyResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(SessionRecallVerifyResult),
);
const decodeSearchResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(SessionRecallSearchResult),
);
const decodeViewResult = Schema.decodeUnknownOption(Schema.fromJsonString(SessionRecallViewResult));
const decodeErrorEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.String,
        message: Schema.optional(Schema.NullOr(Schema.String)),
      }),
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
    /** Server-only: no agent tool reaches it, because it takes a path. */
    readonly verify: (
      input: SessionRecallVerifyInput,
    ) => Effect.Effect<SessionRecallVerifyResult, SessionRecallError>;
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

  const run = Effect.fn("SessionRecallService.run")(function* (
    command: "search" | "view" | "verify",
    request: Record<string, unknown>,
    maxStdinBytes: number,
  ) {
    const stdin = yield* encodeRequest(request).pipe(
      Effect.mapError(() => invalid("The request could not be encoded.")),
    );
    if (Buffer.byteLength(stdin, "utf8") > maxStdinBytes) {
      return yield* invalid(`The request is larger than ${maxStdinBytes / 1024} KiB.`);
    }
    return yield* runner
      .run({
        command: binaryPath,
        args: [command, "--json"],
        stdin,
        timeout,
        maxOutputBytes: MAX_STDOUT_BYTES,
        outputMode: "error",
      })
      .pipe(Effect.mapError(processFailure));
  });

  // stderr is dropped on purpose: it can carry paths and raw index contents.
  const reportedFailure = (output: ProcessRunner.ProcessRunOutput) => {
    const envelope = decodeErrorEnvelope(output.stdout);
    return new SessionRecallError({
      // Use fixed messages per code so arbitrary backend paths never leak to agents.
      code:
        output.code !== 0 && Option.isSome(envelope) && isErrorCode(envelope.value.error.code)
          ? envelope.value.error.code
          : "backend_unavailable",
    });
  };

  const invoke = Effect.fn("SessionRecallService.invoke")(function* (
    command: "search" | "view",
    request: Record<string, unknown>,
  ) {
    const output = yield* run(command, request, MAX_STDIN_BYTES);
    if (output.code === 0 && !output.stdoutInvalidUtf8) return output.stdout;
    return yield* reportedFailure(output);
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
    if (match === null || input.conversationId.includes("..")) {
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

  const verify = Effect.fn("SessionRecallService.verify")(function* (
    input: SessionRecallVerifyInput,
  ) {
    if (!ARCHIVE_HOST.test(input.host)) return yield* invalid("`host` is not an archive host.");
    if (!ARCHIVE_PATH.test(input.logicalPath)) {
      return yield* invalid("`logicalPath` is not a path inside the archive.");
    }
    if (!SHA256_HEX.test(input.sha256)) {
      return yield* invalid("`sha256` must be 64 lowercase hex characters.");
    }
    const { host, logicalPath, sha256 } = input;
    const output = yield* run("verify", { host, logicalPath, sha256 }, MAX_VERIFY_STDIN_BYTES);
    const decoded = output.stdoutInvalidUtf8
      ? Option.none<SessionRecallVerifyResult>()
      : decodeVerifyResult(output.stdout);
    if (Option.isNone(decoded)) {
      return yield* output.code === 0 ? malformed() : reportedFailure(output);
    }
    const result = decoded.value;
    // An unverified answer exits 1. Callers may drop the only other copy on a verified one, so an
    // answer that disagrees with its exit code or with itself is no answer.
    const consistent =
      output.code === (result.verified ? 0 : 1) &&
      (result.location !== null) === result.verified &&
      (result.reason === null) === result.verified;
    return consistent ? result : yield* malformed();
  });

  return SessionRecallService.of({ available, search, view, verify });
});

export const layer = Layer.effect(SessionRecallService, make());

export const layerWith = (options: SessionRecallOptions) =>
  Layer.effect(SessionRecallService, make(options));
