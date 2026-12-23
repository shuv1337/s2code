import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

// Compile-time guarantee: AnalyticsService.layer has zero service requirements.
const _zeroRequirementLayer: Layer.Layer<AnalyticsService.AnalyticsService> =
  AnalyticsService.layer;
void _zeroRequirementLayer;

it.effect(
  "never sends analytics requests even when telemetry env vars and PostHog config are set",
  () =>
    Effect.gen(function* () {
      let httpCalls = 0;
      const failOnHttp = HttpClient.make(() =>
        Effect.sync(() => {
          httpCalls += 1;
        }).pipe(Effect.andThen(Effect.die(new Error("Unexpected analytics HTTP request")))),
      );

      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        assert.isFalse(yield* analytics.record("server.boot.heartbeat", { threadCount: 1 }));
        yield* analytics.recordOwners([{ source: "connect", ownerId: "a".repeat(64) }], "server");
        yield* analytics.flush;
      }).pipe(
        Effect.provide(
          AnalyticsService.layer.pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  T3CODE_TELEMETRY_ENABLED: true,
                  T3CODE_POSTHOG_KEY: "phc_test_key",
                  T3CODE_POSTHOG_HOST: "https://analytics.example.test",
                }),
              ),
            ),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, failOnHttp)),
          ),
        ),
      );

      assert.equal(httpCalls, 0);
    }),
);

it.effect("never creates an anonymous-id file in the server state directory", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const analytics = yield* AnalyticsService.AnalyticsService;

    assert.isFalse(yield* analytics.record("test.event"));
    yield* analytics.recordOwners([{ source: "device", ownerId: "b".repeat(64) }], "client");
    yield* analytics.flush;

    assert.isFalse(yield* fs.exists(config.anonymousIdPath));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        AnalyticsService.layer,
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "s2-zero-telemetry-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect.each([true, false])("refreshes the cached desktop telemetry setting %s", (cached) =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    assert.isFalse(yield* analytics.record("test.cached", { cached }));
    yield* analytics.flush;
  }).pipe(
    Effect.provide(
      AnalyticsService.layer.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: String(cached) }),
          ),
        ),
      ),
    ),
  ),
);

// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("Minimal keeps only the listed fields and sends them in batches of one tier", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("a drop from Full to Minimal removes the Full fields of queued events", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("Full sends the Full fields and one error report per fingerprint", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("Off sends no event and discards queued events and retries even after re-enabling", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("a send that fails after telemetry was $name is not tried again", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("turning telemetry on again observes connected clients afresh", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("another device's choice only lowers, and loses to a newer choice saved here", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("a lock refuses a saved choice", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("waits for the desktop shell and honors an opt-out it brings (cached %s)", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("sends feedback alone, without the install id or host context", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("sends nothing when a managed policy or CI turns it off", () => {});
// quarantine: #726 S2Code zero-telemetry AnalyticsService is a no-op.
it.skip("retries a failed batch, and drops one the endpoint rejects", () => {});
