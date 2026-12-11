import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolCaller from "../mcp/McpToolCaller.ts";
import * as VoiceAuditLog from "./VoiceAuditLog.ts";
import * as VoiceTools from "./VoiceTools.ts";

const silentAudit = Layer.succeed(VoiceAuditLog.VoiceAuditLog, {
  append: () => Effect.void,
  retain: () => Effect.void,
  close: () => Effect.void,
  flush: Effect.void,
});

it.effect("requires each tool's grants before invoking it and bounds sensitive results", () =>
  Effect.gen(function* () {
    let calls = 0;
    const layer = VoiceTools.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("test")),
            getDescriptor: Effect.die("unused"),
          }),
          ServerSettings.layerTest(),
          Layer.succeed(McpToolCaller.McpToolCaller, {
            call: () =>
              Effect.sync(() => {
                calls++;
                return new McpSchema.CallToolResult({
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        apiKey: "fixture-secret",
                        text: "long result ".repeat(1000),
                      }),
                    },
                  ],
                });
              }),
          }),
          silentAudit,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const voice = yield* VoiceTools.VoiceTools;
      const caller = {
        sessionId: "paired",
        scopes: ["orchestration:read", "orchestration:operate"],
      } as const;
      const denied = yield* voice
        .execute(caller, "t3_environment_link", {}, "call-1")
        .pipe(Effect.flip);
      assert.strictEqual(denied.reason, "forbidden");
      assert.strictEqual(calls, 0);
      const output = yield* voice.execute(
        caller,
        "t3_thread_send",
        { threadId: "thread" },
        "call-2",
      );
      assert.strictEqual(calls, 1);
      assert.isFalse(output.includes("fixture-secret"));
      assert.include(output, "[redacted]");
      assert.isAtMost(output.length, 4001);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("strips environmentId when the tool rejects it and reports links as off", () =>
  Effect.gen(function* () {
    const seen: Array<{
      readonly name: string;
      readonly arguments: unknown;
      readonly linkedEnvironments: boolean | undefined;
    }> = [];
    const layer = VoiceTools.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("hub")),
            getDescriptor: Effect.die("unused"),
          }),
          ServerSettings.layerTest(
            {},
            {
              organization: "Test",
              lockedSettings: [],
              limits: { linkedEnvironments: false },
            },
          ),
          silentAudit,
          Layer.succeed(McpToolCaller.McpToolCaller, {
            call: (input) =>
              Effect.sync(() => {
                const fiber = Fiber.getCurrent();
                const scope =
                  fiber &&
                  Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
                seen.push({
                  name: input.name,
                  arguments: input.arguments,
                  linkedEnvironments: scope?.linkedEnvironments,
                });
                return new McpSchema.CallToolResult({ content: [{ type: "text", text: "{}" }] });
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const voice = yield* VoiceTools.VoiceTools;
      const caller = {
        sessionId: "paired",
        scopes: ["orchestration:read", "orchestration:operate", "access:read"],
      } as const;
      yield* voice.execute(caller, "t3_environment_links", { environmentId: "peer" }, "call-1");
      yield* voice.execute(caller, "t3_thread_read", { threadId: "thread" }, "call-2");
      yield* voice.execute(
        caller,
        "t3_worktree_status",
        { environmentId: "peer", clientRequestId: "model" },
        "call-3",
      );
      assert.deepEqual(seen, [
        { name: "t3_environment_links", arguments: {}, linkedEnvironments: false },
        {
          name: "t3_thread_read",
          arguments: { threadId: "thread", environmentId: "hub" },
          linkedEnvironments: false,
        },
        { name: "t3_worktree_status", arguments: {}, linkedEnvironments: false },
      ]);
    }).pipe(Effect.provide(layer));
  }),
);
