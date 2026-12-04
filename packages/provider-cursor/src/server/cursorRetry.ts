// @effect-diagnostics nodeBuiltinImport:off -- Bridges the SDK's internal retry callback to the owning run.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as Schema from "effect/Schema";
import { sanitizeProviderDiagnostic } from "@t3tools/provider-core/server/failure";

export const CURSOR_CHECKPOINT_UNCERTAIN_MESSAGE =
  "Cursor could not confirm that this answer was saved. Automatic replay was stopped; the next message will recover in a fresh Cursor session.";

const RetryDiagnostic = Schema.Struct({
  requestId: Schema.String,
  originalRequestId: Schema.String,
  attempt: Schema.Number,
  decision: Schema.Literals([
    "retry",
    "throw",
    "blocked_after_turn_ended",
    "completed_from_checkpoint",
  ]),
  turnEnded: Schema.Boolean,
  checkpoint: Schema.String,
  cause: Schema.Unknown,
});

export type CursorRetryDiagnostic = typeof RetryDiagnostic.Type;

const diagnosticScope = new NodeAsyncHooks.AsyncLocalStorage<{
  readonly retry: (event: CursorRetryDiagnostic) => void;
  readonly log: ((message: string) => void) | undefined;
}>();
const isRetryDiagnostic = Schema.is(RetryDiagnostic);

NodeDiagnosticsChannel.subscribe("s2code.cursor.retry", (event) => {
  const receive = diagnosticScope.getStore();
  if (receive !== undefined && isRetryDiagnostic(event)) receive.retry(event);
});

export function withCursorRetryDiagnostics<A>(
  receive: (event: CursorRetryDiagnostic) => void,
  run: () => A,
  log?: (message: string) => void,
): A {
  return diagnosticScope.run({ retry: receive, log }, run);
}

export function forwardCursorSdkDiagnosticLine(line: string): boolean {
  if (!line.startsWith("cursor-sdk ")) return false;
  const receive = diagnosticScope.getStore()?.log;
  const marker = line.indexOf("[AGENT_ERROR_DIAGNOSTICS]");
  if (receive !== undefined && marker >= 0) {
    receive(sanitizeProviderDiagnostic(line.slice(marker).split("\n", 1)[0] ?? ""));
  }
  return true;
}

export function cursorRetryCause(cause: unknown) {
  const details = (error: unknown) => {
    if (!(error instanceof Error)) return { name: typeof error };
    const code: unknown = Reflect.get(error, "code");
    return {
      name: sanitizeProviderDiagnostic(error.name).slice(0, 100),
      message: sanitizeProviderDiagnostic(error.message),
      ...(typeof code === "string"
        ? { code: sanitizeProviderDiagnostic(code) }
        : typeof code === "number"
          ? { code }
          : {}),
    };
  };
  return {
    ...details(cause),
    ...(cause instanceof Error && cause.cause !== undefined ? { cause: details(cause.cause) } : {}),
  };
}
