// oxlint-disable effecttsgo/node-builtin-import -- writes a stand-in sess-recall executable for real subprocess runs
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as SessionRecall from "./SessionRecallService.ts";

const fixtureDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sess-recall-fixture-"));
const binaryPath = NodePath.join(fixtureDir, "sess-recall");
const callsPath = NodePath.join(fixtureDir, "calls.jsonl");
const pidPath = NodePath.join(fixtureDir, "pid");
afterAll(() => NodeFS.rmSync(fixtureDir, { recursive: true, force: true }));

// Stands in for sess-recall: answers by query or conversationId and records each call.
NodeFS.writeFileSync(
  binaryPath,
  `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const [command, flag] = process.argv.slice(2);
const req = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify({ argv: [command, flag], req }) + "\\n");
fs.writeFileSync(path.join(__dirname, "pid"), String(process.pid));
const key = command === "search" ? req.query : command === "verify" ? req.logicalPath.slice(5) : req.conversationId;
const fail = (code, message, exit = 2) => {
  process.stdout.write(JSON.stringify({ error: { code, message } }));
  process.exit(exit);
};
if (key === "hang") setInterval(() => {}, 1000);
else if (key === "overflow") process.stdout.write("x".repeat(2 * 1024 * 1024), () => setInterval(() => {}, 1000));
else if (key === "garbage") process.stdout.write("not json");
else if (key === "stderr") { process.stderr.write("SECRET-STDERR " + __filename); process.exit(1); }
else if (key.startsWith("error:")) fail(key.slice(6), "failed at /var/private/index.db and " + __filename);
else if (key === "central:missing") fail("not_found", null, 4);
else if (command === "verify") {
  const [verified, location, reason, exit, schema = "sess-verify.v1"] = key.split(",").map((part) => part === "null" ? null : part);
  process.stdout.write(JSON.stringify({ schema, corpus: "central", verified: verified === "true", location,
    firstVerifiedAt: location && "2026-12-22T08:00:00.000Z", indexedDigestMatch: false, reason, path: "/nas/secret" }));
  process.exitCode = Number(exit);
}
else if (command === "search") process.stdout.write(JSON.stringify({
  corpus: "local", query: req.query, totalHits: 3, queryTimeMs: 4, truncated: false,
  results: [
    { conversationId: "local:live", host: "shuvdev", agent: "claude", title: "Live", workspace: "/p/app",
      startedAt: 1765843200000, score: 1.5, snippet: "…live…", sourcePath: "/secret/live.jsonl",
      s2code: { threadId: "thread-live", rootThreadId: "thread-live", relationship: "root" },
      providerLinks: [{ agent: "claude", externalId: "abc" }] },
    { conversationId: "local:gone", host: "shuvdev", agent: "codex", title: null, workspace: "/p/app",
      startedAt: null, score: 1, snippet: "…gone…", source_path: "/secret/gone.jsonl",
      s2code: { threadId: "thread-gone" } },
    { conversationId: "central:cli", host: "shuvmbp", agent: "pi", title: "CLI", workspace: "/p/app",
      startedAt: "2026-11-01T00:00:00Z", score: 0.5, snippet: "…cli…", s2code: null, providerLinks: null },
  ],
}));
else process.stdout.write(JSON.stringify({
  corpus: req.corpus, conversationId: req.conversationId, host: "shuvdev", agent: "claude",
  title: "Live", workspace: "/p/app", startedAt: 1765843200000, totalMessages: 2,
  offset: req.offset, limit: req.limit, hasMore: false, truncated: false, sourcePath: "/secret/live.jsonl",
  s2code: { threadId: "thread-live" },
  messages: [{ index: 0, role: "user", text: "hi", createdAt: "2026-12-01T00:00:00Z", sourcePath: "/x" },
    { index: 1, role: "assistant", text: "hello", createdAt: 1765843200000, model: "claude-opus-5-5" }],
}));
`,
  { mode: 0o755 },
);

interface Call {
  readonly argv: ReadonlyArray<string>;
  readonly req: Record<string, unknown>;
}
const takeCalls = (): ReadonlyArray<Call> => {
  if (!NodeFS.existsSync(callsPath)) return [];
  const lines = NodeFS.readFileSync(callsPath, "utf8").trim().split("\n");
  NodeFS.rmSync(callsPath);
  return lines.filter((line) => line.length > 0).map((line) => JSON.parse(line) as Call);
};
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const projectRoot = "/p/app";
const caller: SessionRecall.SessionRecallCaller = { projectRoots: [projectRoot, "/wt/app-1"] };

const layerService = (options: SessionRecall.SessionRecallOptions = { binaryPath }) =>
  SessionRecall.layerWith(options).pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeServices.layer),
  );

const digest = "0123456789abcdef".repeat(4);

const recallError = <A>(effect: Effect.Effect<A, SessionRecall.SessionRecallError>) =>
  Effect.flip(effect);

it.layer(layerService())("SessionRecallService", (it) => {
  it.effect("runs search with fixed argv, project scope, and default paging", () =>
    Effect.gen(function* () {
      takeCalls();
      const recall = yield* SessionRecall.SessionRecallService;
      expect(recall.available).toBe(true);
      const result = yield* recall.search({ query: "  deploy  " }, caller);
      expect(takeCalls()).toEqual([
        {
          argv: ["search", "--json"],
          req: {
            query: "deploy",
            scope: "project",
            projectPath: projectRoot,
            limit: 10,
            offset: 0,
          },
        },
      ]);
      expect(result.results.map((hit) => hit.conversationId)).toEqual([
        "local:live",
        "local:gone",
        "central:cli",
      ]);
      expect(result.results.map((hit) => hit.startedAt)).toEqual([
        1765843200000,
        null,
        "2026-11-01T00:00:00Z",
      ]);
      expect(JSON.stringify(result)).not.toMatch(/source_?path/i);
    }),
  );

  it.effect("passes filters and an explicit all scope through", () =>
    Effect.gen(function* () {
      takeCalls();
      const recall = yield* SessionRecall.SessionRecallService;
      yield* recall.search(
        {
          query: "deploy",
          scope: "all",
          projectPath: "/elsewhere",
          host: "shuvmbp",
          agent: "codex",
          since: "2026-01-01",
          until: "2026-12-01",
          limit: 20,
          offset: 5,
          mode: "hybrid",
          noGroup: true,
        },
        { projectRoots: [] },
      );
      expect(takeCalls()[0]?.req).toEqual({
        query: "deploy",
        scope: "all",
        projectPath: "/elsewhere",
        host: "shuvmbp",
        agent: "codex",
        since: "2026-01-01",
        until: "2026-12-01",
        limit: 20,
        offset: 5,
        mode: "hybrid",
        noGroup: true,
      });
    }),
  );

  it.effect("keeps project scope inside the caller's folders", () =>
    Effect.gen(function* () {
      takeCalls();
      const recall = yield* SessionRecall.SessionRecallService;
      yield* recall.search({ query: "q", projectPath: "/wt/app-1/packages/x" }, caller);
      expect(takeCalls()[0]?.req).toMatchObject({ projectPath: "/wt/app-1/packages/x" });
      for (const projectPath of ["/p/other", "/p/app/../other", "/p/app-evil"]) {
        expect(
          yield* recallError(recall.search({ query: "q", projectPath }, caller)),
        ).toMatchObject({ code: "scope_denied" });
        expect(
          yield* recallError(recall.view({ conversationId: "local:live", projectPath }, caller)),
        ).toMatchObject({ code: "scope_denied" });
      }
      expect(
        yield* recallError(recall.search({ query: "q", projectPath: "app" }, caller)),
      ).toMatchObject({ code: "invalid_request" });
      expect(yield* recallError(recall.search({ query: "q" }, { projectRoots: [] }))).toMatchObject(
        { code: "invalid_request", message: expect.stringContaining('"all"') },
      );
      expect(takeCalls()).toEqual([]);
    }),
  );

  it.effect("rejects oversized queries and out-of-range paging before spawning", () =>
    Effect.gen(function* () {
      takeCalls();
      const recall = yield* SessionRecall.SessionRecallService;
      for (const input of [
        { query: "é".repeat(513) },
        { query: "   " },
        { query: "q", limit: 0 },
        { query: "q", limit: 21 },
        { query: "q", offset: -1 },
        { query: "q", limit: 1.5 },
      ]) {
        expect(yield* recallError(recall.search(input, caller))).toMatchObject({
          code: "invalid_request",
        });
      }
      for (const input of [
        { conversationId: "local:live", limit: 51 },
        { conversationId: "local:live", offset: -1 },
        { conversationId: "local:live", maxChars: 0 },
        { conversationId: "local:live", maxChars: 500_001 },
      ]) {
        expect(yield* recallError(recall.view(input, caller))).toMatchObject({
          code: "invalid_request",
        });
      }
      yield* recall.search({ query: "é".repeat(512) }, caller);
      expect(takeCalls()).toHaveLength(1);
    }),
  );

  it.effect("views only corpus-bound conversation ids and strips source paths", () =>
    Effect.gen(function* () {
      takeCalls();
      const recall = yield* SessionRecall.SessionRecallService;
      for (const conversationId of [
        "/home/user/.claude/projects/a.jsonl",
        "abc123",
        "local:",
        "local:a b",
        "local:../secret",
        "local:/tmp/a.jsonl",
        "local:a\\b",
        "local:a\u0000b",
        "remote:abc",
      ]) {
        expect(yield* recallError(recall.view({ conversationId }, caller))).toMatchObject({
          code: "invalid_request",
        });
      }
      expect(
        yield* recallError(
          recall.view({ conversationId: "local:live", corpus: "central" }, caller),
        ),
      ).toMatchObject({ code: "corpus_mismatch" });
      expect(takeCalls()).toEqual([]);

      const view = yield* recall.view(
        { conversationId: "local:live", offset: 2, maxChars: 1000 },
        caller,
      );
      expect(takeCalls()).toEqual([
        {
          argv: ["view", "--json"],
          req: {
            corpus: "local",
            conversationId: "local:live",
            scope: "project",
            projectPath: projectRoot,
            offset: 2,
            limit: 20,
            maxChars: 1000,
          },
        },
      ]);
      expect(view.messages.map((message) => message.text)).toEqual(["hi", "hello"]);
      expect(view.startedAt).toBe(1765843200000);
      expect(view.messages.map((message) => message.createdAt)).toEqual([
        "2026-12-01T00:00:00Z",
        1765843200000,
      ]);
      expect(JSON.stringify(view)).not.toMatch(/source_?path/i);
    }),
  );

  it.effect("maps sess-recall error codes without leaking paths or stderr", () =>
    Effect.gen(function* () {
      const recall = yield* SessionRecall.SessionRecallService;
      for (const code of [
        "unredacted_local_index",
        "unredacted_central_index",
        "corpus_mismatch",
        "scope_denied",
        "not_found",
        "invalid_request",
        "backend_unavailable",
        "timeout",
      ] as const) {
        const error = yield* recallError(recall.search({ query: `error:${code}` }, caller));
        expect(error.code).toBe(code);
        expect(error.message).not.toContain("/var/private/index.db");
        expect(error.message).not.toContain(fixtureDir);
      }
      expect(
        yield* recallError(recall.search({ query: "error:something_new" }, caller)),
      ).toMatchObject({ code: "backend_unavailable" });
      expect(
        yield* recallError(recall.view({ conversationId: "central:missing" }, caller)),
      ).toMatchObject({ code: "not_found", message: "The session was not found." });

      const stderr = yield* recallError(recall.search({ query: "stderr" }, caller));
      expect(stderr.code).toBe("backend_unavailable");
      expect(stderr.message).not.toContain("SECRET");
      expect(stderr.message).not.toContain(fixtureDir);

      expect(yield* recallError(recall.search({ query: "garbage" }, caller))).toMatchObject({
        code: "backend_unavailable",
      });
    }),
  );

  it.effect("verifies an archived file, reading the exit-1 unverified answer as an answer", () =>
    Effect.gen(function* () {
      takeCalls();
      const recall = yield* SessionRecall.SessionRecallService;
      const verify = (answer: string) =>
        recall.verify({ host: "shuvdev", logicalPath: `home/${answer}`, sha256: digest });

      for (const location of ["live", "versions"]) {
        expect(yield* verify(`true,${location},null,0`)).toEqual({
          schema: "sess-verify.v1",
          corpus: "central",
          verified: true,
          location,
          firstVerifiedAt: "2026-12-22T08:00:00.000Z",
          indexedDigestMatch: false,
          reason: null,
        });
      }
      expect(takeCalls()[0]).toEqual({
        argv: ["verify", "--json"],
        req: { host: "shuvdev", logicalPath: "home/true,live,null,0", sha256: digest },
      });
      for (const reason of [
        "digest_or_file_missing",
        "nas_guard_failed",
        "archive_unavailable",
        "invalid_request",
      ]) {
        expect(yield* verify(`false,null,${reason},1`)).toMatchObject({
          verified: false,
          location: null,
          reason,
        });
      }

      // Nothing but a consistent answer may count as proof.
      for (const answer of [
        "true,live,null,1",
        "false,null,digest_or_file_missing,0",
        "true,null,null,0",
        "true,live,nas_guard_failed,0",
        "true,live,null,0,sess-verify.v2",
        "garbage",
        "stderr",
      ]) {
        expect(yield* recallError(verify(answer))).toMatchObject({ code: "backend_unavailable" });
      }
      const error = yield* recallError(verify("error:invalid_request"));
      expect(error.code).toBe("invalid_request");
      expect(error.message).not.toContain("/var/private/index.db");
    }),
  );

  it.effect("refuses a verify request the archive could not have filed, before spawning", () =>
    Effect.gen(function* () {
      takeCalls();
      const recall = yield* SessionRecall.SessionRecallService;
      const valid = { host: "shuvdev", logicalPath: "home/a.jsonl.zst", sha256: digest };
      for (const change of [
        { host: "" },
        { host: "Shuvdev" },
        { host: "../other" },
        { logicalPath: "" },
        { logicalPath: "home" },
        { logicalPath: "/home/a" },
        { logicalPath: "etc/a" },
        { logicalPath: "home/../a" },
        { logicalPath: "home/a/.." },
        { logicalPath: "home/./a" },
        { logicalPath: "home//a" },
        { logicalPath: "home/a\u0000b" },
        { logicalPath: "home/a\nb" },
        { logicalPath: "home/a\n" },
        { logicalPath: "home/a\\b" },
        { logicalPath: `home/${"a".repeat(4096)}` },
        { sha256: digest.toUpperCase() },
        { sha256: digest.slice(1) },
        { sha256: `${digest}\n` },
      ]) {
        expect(yield* recallError(recall.verify({ ...valid, ...change }))).toMatchObject({
          code: "invalid_request",
        });
      }
      expect(takeCalls()).toEqual([]);
      yield* recall
        .verify({ ...valid, logicalPath: "ext/pi-2/true,live,null,0" })
        .pipe(Effect.ignore);
      yield* recall.verify({ ...valid, logicalPath: "home/.hidden/..a" }).pipe(Effect.ignore);
      expect(takeCalls()).toHaveLength(2);
    }),
  );

  it.effect("kills a child whose stdout passes 1 MiB", () =>
    Effect.gen(function* () {
      NodeFS.rmSync(pidPath, { force: true });
      const recall = yield* SessionRecall.SessionRecallService;
      const error = yield* recallError(recall.search({ query: "overflow" }, caller));
      expect(error).toMatchObject({ code: "backend_unavailable" });
      expect(error.message).toContain("1 MiB");
      expect(error.message).not.toContain(fixtureDir);
      expect(isAlive(Number(NodeFS.readFileSync(pidPath, "utf8")))).toBe(false);
    }),
  );
});

it.live("kills a child that does not answer in time", () =>
  Effect.gen(function* () {
    NodeFS.rmSync(pidPath, { force: true });
    const recall = yield* SessionRecall.SessionRecallService;
    for (const call of [
      Effect.asVoid(recall.search({ query: "hang" }, caller)),
      Effect.asVoid(recall.verify({ host: "shuvdev", logicalPath: "home/hang", sha256: digest })),
    ]) {
      expect(yield* recallError(call)).toMatchObject({ code: "timeout" });
      expect(isAlive(Number(NodeFS.readFileSync(pidPath, "utf8")))).toBe(false);
    }
  }).pipe(Effect.provide(layerService({ binaryPath, timeout: "1 second" }))),
);

it.effect("reports a missing binary as unavailable", () =>
  Effect.gen(function* () {
    const recall = yield* SessionRecall.SessionRecallService;
    expect(recall.available).toBe(false);
    for (const call of [
      Effect.asVoid(recall.search({ query: "q" }, caller)),
      Effect.asVoid(recall.verify({ host: "shuvdev", logicalPath: "home/a", sha256: digest })),
    ]) {
      const error = yield* recallError(call);
      expect(error).toMatchObject({ code: "backend_unavailable" });
      expect(error.message).not.toContain(fixtureDir);
    }
  }).pipe(
    Effect.provide(layerService({ binaryPath: NodePath.join(fixtureDir, "missing-binary") })),
  ),
);

// MCP tools, through the production registration.

const environmentId = EnvironmentId.make("session-recall-environment");
const projectId = ProjectId.make("project:mcp-test");
const callerThreadId = ThreadId.make("thread-caller");
const liveThread = McpToolAccessTestkit.liveThreadShell(ThreadId.make("thread-live"));

const layerSeed = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:session-recall"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-12-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "App",
        workspaceRoot: projectRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [McpToolAccessTestkit.liveThreadShell(callerThreadId), liveThread].map(
        (shell): OrchestrationV2DomainEvent => ({
          id: EventId.make(`seed:session-recall:${shell.id}`),
          type: "thread.created",
          threadId: shell.id,
          occurredAt: shell.createdAt,
          payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
        }),
      ),
    });
  }),
);

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "session-recall",
  thread: {
    threadId: callerThreadId,
    providerSessionId: "session-recall",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "session-recall", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "session-recall", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const layerMcp = (options: SessionRecall.SessionRecallOptions = { binaryPath }) =>
  McpHttpServer.layerSessionRecallToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerService(options)),
    Layer.provide(ThreadViewers.layer),
    Layer.provideMerge(
      layerSeed.pipe(
        Layer.provideMerge(
          McpToolkitSupport.makeMcpTestBaseLayer({
            prefix: "t3-session-recall-",
            name: "session-recall",
          }),
        ),
      ),
    ),
  );

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
        Effect.provideService(McpSchema.McpServerClient, client),
      ),
  );

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.layer(layerMcp())("t3_session_search and t3_session_view", (it) => {
  it.effect("search links live threads and keeps historical ones", () =>
    Effect.gen(function* () {
      takeCalls();
      const server = yield* McpServer.McpServer;
      expect(server.tools.map(({ tool }) => tool.name).sort()).toEqual([
        "t3_history_eviction_report",
        "t3_session_search",
        "t3_session_view",
      ]);
      const result = yield* callTool("t3_session_search", { query: "deploy", limit: 99 });
      expect(result.isError).not.toBe(true);
      expect(takeCalls()[0]?.req).toMatchObject({
        scope: "project",
        projectPath: projectRoot,
        limit: 20,
      });
      const [live, gone, cli] = (
        result.structuredContent as {
          results: ReadonlyArray<{ s2code?: Record<string, unknown> }>;
        }
      ).results;
      expect(live?.s2code).toEqual({
        threadId: "thread-live",
        rootThreadId: "thread-live",
        relationship: "root",
        projectId,
        link: McpInvocationContext.threadLinkFor(threadScope, liveThread.id, liveThread.title),
        evicted: false,
      });
      expect(gone?.s2code).toEqual({ threadId: "thread-gone", evicted: false });
      expect(cli?.s2code).toBeUndefined();
      expect(JSON.stringify(result.structuredContent)).not.toMatch(/source_?path/i);
    }),
  );

  it.effect("reports the eviction ledger, and marks a thread evicted while stubs may remain", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const liveIsEvicted = Effect.map(
        callTool("t3_session_view", { conversationId: "local:live" }),
        ({ structuredContent }) =>
          (structuredContent as { s2code?: { evicted?: boolean } }).s2code?.evicted,
      );
      yield* sql`
        INSERT INTO orchestration_v2_body_archive (
          thread_id, export_file_name, export_sha256, export_revision, archive_host,
          archive_logical_path, verified_at, verified_location, state, updated_at
        )
        VALUES (${liveThread.id}, 'f', 's', 'r', 'h', 'home/f', 't', 'live', 'evicted', 't')
      `;
      expect(yield* liveIsEvicted).toBe(true);
      const result = yield* callTool("t3_history_eviction_report", {});
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        mode: "off",
        ledger: { evicted: 1 },
        skipped: { not_settled: 2 },
        verification: null,
      });

      for (const state of ["evicting", "aborted", "restoring", "restore_failed"]) {
        yield* sql`UPDATE orchestration_v2_body_archive SET state = ${state}`;
        expect(yield* liveIsEvicted, state).toBe(true);
      }
      yield* sql`UPDATE orchestration_v2_body_archive SET state = 'restored'`;
      expect(yield* liveIsEvicted).toBe(false);
    }),
  );

  it.effect("view enriches the thread and maps typed failures", () =>
    Effect.gen(function* () {
      const view = yield* callTool("t3_session_view", { conversationId: "local:live" });
      expect(view.structuredContent).toMatchObject({
        conversationId: "local:live",
        s2code: { threadId: "thread-live", projectId, evicted: false },
      });
      expect(
        declaredFailure(
          yield* callTool("t3_session_search", { query: "q", projectPath: "/p/other" }),
        ),
      ).toMatchObject({
        code: "capability_denied",
        message: expect.stringMatching(/^scope_denied: /),
      });
      expect(
        declaredFailure(yield* callTool("t3_session_view", { conversationId: "central:missing" })),
      ).toMatchObject({
        code: "invalid_request",
        message: "not_found: The session was not found.",
      });
      expect(
        declaredFailure(
          yield* callTool("t3_session_search", { query: "error:unredacted_local_index" }),
        ),
      ).toMatchObject({
        code: "capability_denied",
        message: expect.stringMatching(/^unredacted_local_index: /),
      });
      expect(
        declaredFailure(yield* callTool("t3_session_view", { conversationId: "/tmp/a.jsonl" })),
      ).toMatchObject({ code: "invalid_request" });
    }),
  );
});

it.effect("advertises no session tools without sess-recall", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools).toEqual([]);
  }).pipe(Effect.provide(layerMcp({ binaryPath: NodePath.join(fixtureDir, "missing-binary") }))),
);
