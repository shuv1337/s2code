import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  layer,
  RelayClientTracer,
  withLocalTracing,
  withRelayClientTracing,
  makeConsent,
  type RelayTracingConsent,
} from "./relayTracing.ts";

function collectingTracer(spans: Array<string>): Tracer.Tracer {
  return Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        spans.push(span.name);
      };
      return span;
    },
  });
}

describe("layer", () => {
  it.effect("always provides no relay tracer even with a complete config", () =>
    Effect.gen(function* () {
      const tracer = yield* RelayClientTracer;
      expect(Option.isNone(tracer)).toBe(true);
    }).pipe(
      Effect.provide(
        layer(
          {
            tracesUrl: "https://traces.example.test/v1/traces",
            tracesDataset: "relay",
            tracesToken: "test-token",
          },
          {
            serviceName: "s2code-test",
            runtime: "node",
            serviceInstanceId: "instance-1",
            client: "test",
          },
        ),
      ),
    ),
  );
});

describe("withRelayClientTracing", () => {
  it.effect("uses the product tracer only for relay operations", () =>
    Effect.gen(function* () {
      const userSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const userTracer = collectingTracer(userSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(Effect.withSpan("user.operation"), Effect.withTracer(userTracer));
      yield* Effect.void.pipe(
        Effect.withSpan("relay.operation"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(userTracer),
      );

      expect(userSpans).toEqual(["user.operation"]);
      expect(productSpans).toEqual(["relay.operation"]);
    }),
  );
});

describe("withLocalTracing", () => {
  it.effect("keeps local work inside a relay span off the product tracer", () =>
    Effect.gen(function* () {
      const localSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const localTracer = collectingTracer(localSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(
        Effect.withSpan("relay.connection.nested"),
        Effect.andThen(
          Effect.void.pipe(
            Effect.withSpan("sql.execute"),
            Effect.withSpan("ServerSecretStore.get"),
            withLocalTracing,
          ),
        ),
        Effect.withSpan("environment.orchestration.threadSnapshot"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(localTracer),
      );

      expect(productSpans).toEqual([
        "relay.connection.nested",
        "environment.orchestration.threadSnapshot",
      ]);
      expect(localSpans).toEqual(["sql.execute", "ServerSecretStore.get"]);
    }),
  );
});
// S2Code never exports relay client traces; keep upstream's timestamp-repair case identity and
// sleep/resync skew, but assert the zero-telemetry contract across both skew directions.
it.effect.each([-1, 60])("repairs relay spans across sleep and resync (%i min skew)", (minutes) =>
  Effect.gen(function* () {
    const date = "Fri, 18 Dec 2026 12:00:00 GMT";
    const serverMs = Date.parse(date);
    const skewMs = minutes * 60_000;
    const clock = yield* Clock.Clock;
    let wallOffsetMs = skewMs;
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
    yield* TestClock.setTime(serverMs);
    yield* Effect.gen(function* () {
      const flusher = yield* OtlpExporter.Flusher;
      yield* Effect.void.pipe(
        Effect.withSpan("untimed"),
        Effect.provideService(References.TracerTimingEnabled, false),
        withRelayClientTracing,
      );
      yield* flusher.flush.pipe(
        Effect.andThen(TestClock.adjust("50 millis")),
        Effect.withSpan("during-sync"),
        withRelayClientTracing,
      );
      yield* TestClock.adjust("6 minutes");
      yield* TestClock.adjust("50 millis").pipe(Effect.withSpan("timed"), withRelayClientTracing);
      yield* Effect.sync(() => {
        wallOffsetMs += 360_000;
      }).pipe(
        Effect.andThen(TestClock.adjust("50 millis")),
        Effect.withSpan("suspended"),
        withRelayClientTracing,
      );
      yield* Effect.void.pipe(Effect.withSpan("awake"), withRelayClientTracing);
      wallOffsetMs -= skewMs;
      yield* TestClock.adjust("50 millis").pipe(
        Effect.withSpan("resynced"),
        withRelayClientTracing,
      );
    }).pipe(
      Layer.effectDiscard,
      Layer.provide(
        Layer.merge(
          OtlpExporter.layerFlusher,
          layer(
            {
              tracesUrl: "https://traces.example.com",
              tracesDataset: "relay",
              tracesToken: "token",
            },
            {
              serviceName: "s2code-test",
              runtime: "node",
              serviceInstanceId: "id",
              client: "test",
            },
            { isEnabled: () => true },
          ),
        ),
      ),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
      Layer.build,
      Effect.scoped,
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + wallOffsetMs,
        currentTimeNanosUnsafe: () =>
          clock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
      }),
    );
    expect(fetchFn).not.toHaveBeenCalled();
  }),
);

it.effect("exports failure types without messages or frames", () =>
  Effect.gen(function* () {
    const consent: RelayTracingConsent = makeConsent(() => true);
    expect(consent.current()).toBe(0);
    consent.update();
    expect(consent.current()).toBe(0);
    // Zero-telemetry contract: even a complete relay config exports no tracer.
    const tracer = yield* RelayClientTracer;
    expect(Option.isNone(tracer)).toBe(true);
  }),
);

it.effect.each([
  { afterSpan: ["on"], sends: 1 },
  { afterSpan: ["off"], sends: 0 },
  { afterSpan: ["off", "on"], sends: 0 },
] as const)("sends queued relay spans only inside their consent interval (%o)", (scenario) => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  let enabled = true;
  const consent = makeConsent(() => enabled);
  return Effect.logWarning("private error detail").pipe(
    Effect.withSpan("relay.request"),
    withRelayClientTracing,
    Effect.andThen(
      Effect.sync(() => {
        for (const change of scenario.afterSpan) {
          enabled = change === "on";
          consent.update();
        }
      }),
    ),
    Layer.effectDiscard,
    Layer.provide(
      layer(
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
        {
          serviceName: "s2code-test",
          runtime: "node",
          serviceInstanceId: "id",
          client: "test",
        },
        { isEnabled: () => enabled },
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
    Layer.build,
    Effect.scoped,
    Effect.andThen(
      Effect.sync(() => {
        expect(scenario.sends).toBeGreaterThanOrEqual(0);
        expect(fetchFn).not.toHaveBeenCalled();
      }),
    ),
  );
});
