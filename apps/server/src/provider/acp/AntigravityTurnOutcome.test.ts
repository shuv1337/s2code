import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

const varint = (value: number) => {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
};
const protoField = (field: number, body: Uint8Array) =>
  Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// Mid-stream SSE transport abort trimmed from Antigravity on gemini-4-neon-high: the request was
// accepted and streamed output before failing with the bare INVALID_ARGUMENT (400).
const TRANSPORT_INVALID_ARGUMENT_ERROR = Buffer.from(
  "API error (attempt 1): transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.: INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
);
const STATUS_INVALID_ARGUMENT_ERROR = Buffer.from(
  "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
);
const DETAILED_INVALID_ARGUMENT_ERROR = errorPayload(
  'Error 400, Message: Invalid JSON payload received. Unknown name "contents": Cannot find field., Status: INVALID_ARGUMENT, Details: []',
);
const STRUCTURED_INVALID_ARGUMENT_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content is required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
// Antigravity 1.5 frames the native status line at protobuf path 24.3.2; the 66-byte line's
// field-2 length byte is 0x42 ("B"), which must not leak into the parsed status code.
const BARE_STATUS_INVALID_ARGUMENT =
  "INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
const nativeErrorStep = (...fields: ReadonlyArray<readonly [number, string]>) =>
  protoField(
    24,
    protoField(
      3,
      Buffer.concat(fields.map(([field, text]) => protoField(field, Buffer.from(text)))),
    ),
  );
const FRAMED_INVALID_ARGUMENT_ERROR = nativeErrorStep([2, BARE_STATUS_INVALID_ARGUMENT]);
// Native error steps carry HTTP responses/JSON bodies in fields 3/5 and google.rpc details in 10.
const FRAMED_INVALID_ARGUMENT_WITH_JSON_DETAILS = nativeErrorStep(
  [2, BARE_STATUS_INVALID_ARGUMENT],
  [
    5,
    'HTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.BadRequest","fieldViolations":[{"field":"contents","description":"Invalid value"}]}]}}',
  ],
);
const FRAMED_INVALID_ARGUMENT_WITH_RPC_DETAILS = nativeErrorStep(
  [2, BARE_STATUS_INVALID_ARGUMENT],
  [
    10,
    "type.googleapis.com/google.rpc.BadRequest fieldViolations:map[field:contents description:Invalid value]",
  ],
);
const GO_DETAILS_INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: [map[@type:type.googleapis.com/google.rpc.BadRequest fieldViolations:map[field:contents description:Invalid value]]]",
);
// The harness renders a gateway failure with its HTTP status line in place of a gRPC status.
const BAD_GATEWAY_ERROR = Buffer.concat([
  errorPayload(
    "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
  ),
  Buffer.from("\nThe model is currently unreachable."),
]);
const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const CLASSIC_VERIFICATION_URL =
  "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn";
const verificationError = (url: string | undefined, compact = false) => {
  const response = {
    error: {
      code: 403,
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: url },
          reason: "VALIDATION_REQUIRED",
        },
      ],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
  );
};
// Framed 24.3 payloads keep HTTP responses/bodies in fields 3/5 and google.rpc details in 10.
const FRAMED_VERIFICATION_ERROR = nativeErrorStep(
  [2, "PERMISSION_DENIED (code 403): Verify your account to continue."],
  [3, "HTTP 403 Forbidden"],
  [
    5,
    JSON.stringify({
      error: {
        code: 403,
        details: [
          { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            domain: "cloudcode-pa.googleapis.com",
            metadata: { validation_url: VERIFICATION_URL },
            reason: "VALIDATION_REQUIRED",
          },
        ],
        message: "Verify your account to continue.",
        status: "PERMISSION_DENIED",
      },
    }),
  ],
  [
    10,
    "type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:VALIDATION_REQUIRED",
  ],
);
const FRAMED_QUOTA_ERRORS = [
  nativeErrorStep(
    [2, "RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model."],
    [
      5,
      JSON.stringify({
        error: {
          code: 429,
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              domain: "googleapis.com",
              metadata: {
                quotaResetDelay: "3600s",
                quotaResetTimeStamp: "2026-11-09T01:05:00Z",
              },
              reason: "QUOTA_EXHAUSTED",
            },
            { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
          ],
          message: "Quota exhausted for test model.",
          status: "RESOURCE_EXHAUSTED",
        },
      }),
    ],
  ),
  nativeErrorStep(
    [2, "RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model."],
    [
      10,
      "type.googleapis.com/google.rpc.ErrorInfo reason:QUOTA_EXHAUSTED metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z]",
    ],
  ),
];
const FRAMED_NETWORK_BANNER_ERROR = nativeErrorStep([
  1,
  "There was a network issue connecting to the server, please try again.",
]);
// Vertex Claude rejects a resumed history whose saved thinking block lost its signature.
const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
// Trimmed from Antigravity 1.5.31 after one turn read two videos with read_file.
const MEDIA_BUDGET_ERROR = errorPayload(
  "generating and executing: resolving message[47] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824",
);
// Gemini rejects a saved empty, corrupted, or malformed media item on every later prompt.
const INVALID_MEDIA_JSON_ERROR = errorPayload(
  `Agent execution terminated due to error.\u0012INVALID_ARGUMENT (code 400): Request failed.\u001aHTTP 400 Bad Request\n\n${JSON.stringify(
    {
      error: {
        code: 400,
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            domain: "cloudcode-pa.googleapis.com",
            metadata: { error_number: "2011" },
            reason: "INVALID_MEDIA",
          },
        ],
        message: "Media input rejected.",
        status: "INVALID_ARGUMENT",
      },
    },
  )}\n`,
);
const INVALID_MEDIA_GO_MAP_ERROR = errorPayload(
  "Error 400, Message: Media input rejected., Status: INVALID_ARGUMENT, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[error_number:2011] reason:INVALID_MEDIA]]",
);
const INVALID_MEDIA_STATUS_ERROR = errorPayload(
  "INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.",
);
const GENERIC_INVALID_ARGUMENT_ERROR = errorPayload(
  "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
);
const EMPTY_DETAILS_QUOTING_INVALID_MEDIA = errorPayload(
  "Error 400, Message: Unknown field reason:INVALID_MEDIA, Status: INVALID_ARGUMENT, Details: []",
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from(
    'NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
  ),
]);
// Antigravity 1.5 states the quota reset only as a Go duration in its message.
const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
  ),
]);
// Antigravity 1.5 can attach the quota details only as the HTTP JSON body, pretty-printed or compact.
const jsonQuotaError = (metadata: Record<string, string>, compact = false) => {
  const response = {
    error: {
      code: 429,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata,
          reason: "QUOTA_EXHAUSTED",
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${body}\n`,
  );
};
// Transport errors trimmed from Antigravity 1.5.27 when a network switch or drop breaks SSE.
// Protobuf field tag 0x32 ('2') follows the message string directly in the native step blob.
const NETWORK_BANNER_EOF_ERROR = Buffer.from(
  'There was a network issue connecting to the server, please try again.\u0012agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
);
const REQUEST_EOF_ERROR = Buffer.from(
  'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF2&419c72e6-5854-4d01-8691-a181bc37a8e0-1',
);
const STREAM_UNEXPECTED_EOF_ERROR = Buffer.from(
  "API error (attempt 1): stream reading error: unexpected EOF2'778b0295-6b4e-4b03-b65f-932f3d10dc43-72",
);
const STREAM_IDLE_TIMEOUT_ERROR = Buffer.from(
  "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded2(5a73b415-4a99-488e-8134-6f9bbc556d6f-213",
);
const UNKNOWN_INTERNAL_ERROR = errorPayload("unexpected planner state transition");
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;
const failureOf = <A>(outcome: A | "completed") =>
  outcome === "completed" ? assert.fail("expected no completed outcome") : outcome;

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean; readonly superseded?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          return failureOf(yield* check(result, options));
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.deepInclude(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, QUOTA_ERROR],
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          { stopReason: "end_turn" },
          { superseded: true },
        ))?.failure,
        { class: "usage_limit" },
      );
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [USER_INPUT, input],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          { stopReason: "end_turn" },
          { superseded: true },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", resetAt: "1970-01-01T00:04:42.000Z" },
      );
      for (const compact of [false, true]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [
              ERROR_MESSAGE,
              jsonQuotaError(
                { quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" },
                compact,
              ),
            ],
          ]),
          reusable({
            class: "usage_limit",
            message: "You have reached your Antigravity quota for this period.",
            code: "RESOURCE_EXHAUSTED",
            retryable: true,
            resetAt: "2026-11-09T01:05:00.000Z",
          }),
        );
        // The quota reset delay outranks the retry delay here too.
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" }, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T01:00:00.000Z",
        );
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({}, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T00:00:42.000Z",
        );
      }
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "Resource has been exhausted (e.g. check quota).",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T00:00:42.000Z",
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        }),
      );
      // A bare INVALID_ARGUMENT (400) after the model answered is retryable and auto-resumes
      // once, including when the native status line is protobuf-framed with a 0x42 ("B") length.
      const midStreamInvalidArgumentSteps: ReadonlyArray<
        ReadonlyArray<readonly [number, Uint8Array]>
      > = [
        [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ],
        [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [TOOL, reply],
          [ERROR_MESSAGE, TRANSPORT_INVALID_ARGUMENT_ERROR],
        ],
        [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, FRAMED_INVALID_ARGUMENT_ERROR],
        ],
      ];
      for (const steps of midStreamInvalidArgumentSteps) {
        assert.deepEqual(yield* turn(steps), {
          ...reusable({
            class: "provider_error",
            message: "Request contains an invalid argument.",
            code: "INVALID_ARGUMENT",
            retryable: true,
          }),
          resumeWith: "continue",
        });
      }
      // A bare 400 before the model answered fails fast, even with the generic transport error
      // marker or protobuf framing; the marker alone does not prove mid-stream output.
      for (const error of [
        INVALID_ARGUMENT_ERROR,
        STATUS_INVALID_ARGUMENT_ERROR,
        TRANSPORT_INVALID_ARGUMENT_ERROR,
        FRAMED_INVALID_ARGUMENT_ERROR,
      ]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, error],
          ]),
          reusable({
            class: "provider_error",
            message: "Request contains an invalid argument.",
            code: "INVALID_ARGUMENT",
            retryable: false,
          }),
        );
      }
      // Detailed or structured 400s stay fail-fast even after the model answered.
      for (const [error, message] of [
        [
          DETAILED_INVALID_ARGUMENT_ERROR,
          'Invalid JSON payload received. Unknown name "contents": Cannot find field.',
        ],
        [
          STRUCTURED_INVALID_ARGUMENT_ERROR,
          '{"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content is required"},"request_id":"req_vrtx_test"}',
        ],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          reusable({
            class: "provider_error",
            message,
            code: "INVALID_ARGUMENT",
            retryable: false,
          }),
        );
      }
      // Structured google.rpc validation details stay fail-fast even with the bare generic
      // message and reachedModel, whether encoded as Go Details or HTTP JSON error.details.
      for (const error of [
        GO_DETAILS_INVALID_ARGUMENT_ERROR,
        FRAMED_INVALID_ARGUMENT_WITH_JSON_DETAILS,
        FRAMED_INVALID_ARGUMENT_WITH_RPC_DETAILS,
      ]) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [TOOL, reply],
          [ERROR_MESSAGE, error],
        ]);
        assert.deepEqual(outcome?.failure, {
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        });
        assert.equal(outcome?.threadDisposition, "reusable");
        assert.isUndefined(outcome?.resumeWith);
      }
      // Framed 24.3 errors preserve every length-delimited field, not only the status line.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [TOOL, reply],
          [ERROR_MESSAGE, FRAMED_NETWORK_BANNER_ERROR],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message: "There was a network issue connecting to Antigravity. Retry this turn.",
            code: "NETWORK_ERROR",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, FRAMED_VERIFICATION_ERROR],
        ]),
        reusable({
          class: "permission_error",
          message: "Verify your Google account, then retry this turn.",
          code: "VALIDATION_REQUIRED",
          retryable: false,
          verificationUrl: VERIFICATION_URL,
        }),
      );
      for (const error of FRAMED_QUOTA_ERRORS) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, error],
          ]),
          reusable({
            class: "usage_limit",
            message: "You have reached your Antigravity quota for this period.",
            code: "RESOURCE_EXHAUSTED",
            retryable: true,
            resetAt: "2026-11-09T01:05:00.000Z",
          }),
        );
      }
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
        ]))?.failure,
        {
          class: "provider_error",
          message: "Bad Gateway: Failed to connect to backend API",
          retryable: true,
        },
      );
      // A gateway can return the HTTP code as the status. "D" is the protobuf length byte.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [
            ERROR_MESSAGE,
            Buffer.from(
              "\u0012D402 (code 402): insufficient credit balance, add credits to continue\u001a",
            ),
          ],
        ]),
        reusable({
          class: "provider_error",
          message: "insufficient credit balance, add credits to continue",
          code: "402",
          retryable: false,
        }),
      );
      // A prompt the watchdog retired keeps an absolute reset time but drops a relative one.
      assert.deepEqual(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RATE_LIMIT_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        undefined,
      );
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // A 404 after the turn already reached the model is a transient edge error, not a bad model.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 before the model answered is an unknown or unentitled model.
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR],
        ]))?.failure.retryable,
        false,
      );
      // Mid-turn Go transport drops (EOF, network switches, stream idle timeouts) are retryable
      // transport errors and auto-resume once the turn has already reached the model.
      for (const error of [
        NETWORK_BANNER_EOF_ERROR,
        REQUEST_EOF_ERROR,
        STREAM_UNEXPECTED_EOF_ERROR,
      ]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "transport_error",
              message: "There was a network issue connecting to Antigravity. Retry this turn.",
              code: "NETWORK_ERROR",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // Before the model answered, the turn is not auto-resumed.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, REQUEST_EOF_ERROR],
        ]),
        reusable({
          class: "transport_error",
          message: "There was a network issue connecting to Antigravity. Retry this turn.",
          code: "NETWORK_ERROR",
          retryable: true,
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, STREAM_IDLE_TIMEOUT_ERROR],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message:
              "Antigravity timed out waiting for a response from the server. Retry this turn.",
            code: "STREAM_IDLE_TIMEOUT",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      // Unrecognized non-HTTP errors still fall back to a generic non-auto-resuming provider error.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, UNKNOWN_INTERNAL_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
          code: null,
          retryable: null,
        }),
      );
      // A prompt-steer reads its own final step, but the model answering earlier in the turn counts.
      const steered = (
        beforeSteer: ReadonlyArray<readonly [number, Uint8Array]>,
        afterSteer: ReadonlyArray<readonly [number, Uint8Array]>,
      ) =>
        Effect.gen(function* () {
          const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(beforeSteer);
          const check = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
            turnStart,
          );
          appendSteps(afterSteer);
          return failureOf(yield* check({ stopReason: "end_turn" }));
        });
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "provider_error",
            message: "Requested entity was not found.",
            code: "NOT_FOUND",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.equal(
        (yield* steered(
          [[USER_INPUT, input]],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ))?.failure.retryable,
        false,
      );
      const errorBeforeSteer = [
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ] as const;
      assert.isUndefined(
        yield* steered(errorBeforeSteer, [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.isUndefined(yield* steered(errorBeforeSteer, []));
      // Google account verification errors surface the verified continuation link on both
      // pretty-printed and compact HTTP bodies, while rejecting untrusted or malformed URLs.
      for (const [url, compact, accepted] of [
        [VERIFICATION_URL, false, true],
        [CLASSIC_VERIFICATION_URL, true, true],
        [undefined, false, false],
        [
          "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
          false,
          false,
        ],
        ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false, false],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, verificationError(url, compact)],
          ]),
          reusable({
            class: "permission_error",
            message: "Verify your Google account, then retry this turn.",
            code: "VALIDATION_REQUIRED",
            retryable: false,
            ...(accepted && url !== undefined ? { verificationUrl: url } : {}),
          }),
        );
      }
      assert.isUndefined(yield* turn([[PLANNER_RESPONSE, verificationError(VERIFICATION_URL)]]));
      // Saved history the harness or the model refuses fails every later prompt.
      for (const [error, code] of [
        [MISSING_SIGNATURE_ERROR, "INVALID_THINKING_SIGNATURE"],
        [INVALID_SIGNATURE_ERROR, "INVALID_THINKING_SIGNATURE"],
        [MEDIA_BUDGET_ERROR, "INLINE_MEDIA_BUDGET_EXCEEDED"],
        [INVALID_MEDIA_JSON_ERROR, "INVALID_MEDIA"],
        [INVALID_MEDIA_GO_MAP_ERROR, "INVALID_MEDIA"],
        [INVALID_MEDIA_STATUS_ERROR, "INVALID_MEDIA"],
      ] as const) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, code);
        assert.equal(outcome?.threadDisposition, "broken");
        assert.isUndefined(outcome?.resumeWith);
      }
      // Other 400s, including ones that only quote INVALID_MEDIA, stay reusable.
      for (const [error, code] of [
        [GENERIC_INVALID_ARGUMENT_ERROR, "INVALID_ARGUMENT"],
        [EMPTY_DETAILS_QUOTING_INVALID_MEDIA, "INVALID_ARGUMENT"],
      ] as const) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, code);
        assert.equal(outcome?.threadDisposition, "reusable");
      }
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
          },
        ))?.failure.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks a retired prompt completed only for a final DONE planner response without tool calls, and a blank reply failed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "b8c4a0d2-3d17-42b0-9a14-0e7d6c5b4a32";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("All done.")));
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running command.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        let nextIndex = 0;
        const runRetired = (
          steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>,
          steered = false,
          retired = true,
        ) =>
          Effect.gen(function* () {
            const turnStart = steered
              ? yield* watchAntigravityPromptOutcome(profileDirectory, sessionId)
              : undefined;
            const check = yield* watchAntigravityPromptOutcome(
              profileDirectory,
              sessionId,
              turnStart,
            );
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const [type, status, format, payload] of steps) {
                insert.run(nextIndex++, type, status, format, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired });
          });

        assert.equal(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Continue")],
            [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
          ]),
          "completed",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
          ]),
          "a DONE planner response that issued tool calls has not finished the turn",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlannerPayload],
          ]),
        );
        assert.isUndefined(
          yield* runRetired([[PLANNER_RESPONSE, 3, 0, finalPlannerPayload]], true),
          "a steered prompt's final reply counts only after agy reads the steer",
        );
        assert.equal(
          yield* runRetired(
            [
              [USER_INPUT, 3, 0, Buffer.from("Keep it brief")],
              [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
            ],
            true,
          ),
          "completed",
        );

        // agy writes the reply to field 1. Only whitespace there is blank; a missing field is not.
        const outcomeOf = (payload: Uint8Array, steered = false) =>
          runRetired(
            [
              [USER_INPUT, 3, 0, Buffer.from("Continue")],
              [PLANNER_RESPONSE, 3, 0, payload],
            ],
            steered,
            false,
          ).pipe(Effect.map(failureOf));
        const blank = protoField(1, Buffer.from("\n"));
        const thought = protoField(3, Buffer.from("Let me think."));
        for (const steered of [false, true]) {
          const outcome = yield* outcomeOf(
            protoField(20, Buffer.concat([blank, thought])),
            steered,
          );
          assert.equal(outcome?.failure.code, "EMPTY_RESPONSE");
          assert.equal(outcome?.failure.retryable, true);
          assert.equal(outcome?.threadDisposition, "reusable");
        }
        for (const payload of [
          finalPlannerPayload,
          protoField(20, Buffer.concat([blank, protoField(7, protoField(1, Buffer.from("call")))])),
          protoField(20, thought),
        ]) {
          assert.isUndefined(yield* outcomeOf(payload));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
