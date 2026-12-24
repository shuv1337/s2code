import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Per-thread serialization shared by body restore, eviction, and export writes. */
export class ThreadBodyLock extends Context.Service<
  ThreadBodyLock,
  {
    readonly withLock: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/orchestration-v2/ThreadBodyLock") {}

export const layer = Layer.effect(
  ThreadBodyLock,
  Effect.map(KeyedLock.make<ThreadId>(), (locks) =>
    ThreadBodyLock.of({ withLock: locks.withLock }),
  ),
);
