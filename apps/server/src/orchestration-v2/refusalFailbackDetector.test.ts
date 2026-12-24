import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { acpUnfinishedStopMessage } from "@t3tools/provider-acp/server/adapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { openCodeSessionErrorFailure } from "@t3tools/provider-opencode/server";
import { openCode2ExecutionFailure } from "@t3tools/provider-opencode/server/v2/adapter";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { providerFailureFromResult } from "./Adapters/ClaudeAdapter.ts";
import {
  codexErrorInfoCode,
  codexTerminalFailureClass,
  withCodexManagedFailure,
} from "./Adapters/CodexAdapter.ts";
import { isSafetyRefusalFailure, resolveUpstreamVendor } from "./refusalFailbackDetector.ts";

const driver = (kind: string) => ProviderDriverKind.make(kind);
const receivedAt = DateTime.makeUnsafe("2026-12-11T00:00:00.000Z");

const catalog = (
  slug: string,
  options?: { readonly isCustom?: boolean; readonly aliases?: ReadonlyArray<string> },
): Pick<ServerProvider, "models"> => ({
  models: [
    {
      slug,
      name: slug,
      isCustom: options?.isCustom ?? false,
      capabilities: null,
      ...(options?.aliases === undefined ? {} : { aliases: options.aliases }),
    },
  ],
});

function claudeResultFailure(
  overrides: Record<string, unknown>,
): OrchestrationV2ProviderFailure | null {
  return providerFailureFromResult(
    {
      type: "result",
      subtype: "success",
      is_error: true,
      result: "",
      errors: [],
      num_turns: 1,
      duration_ms: 100,
      duration_api_ms: 90,
      total_cost_usd: 0,
      session_id: "sess-1",
      uuid: "uuid-1",
      usage: {},
      modelUsage: {},
      permission_denials: [],
      ...overrides,
    } as never,
    receivedAt,
  );
}

function codexMappedFailure(
  errorInfo: Parameters<typeof codexTerminalFailureClass>[0],
  message: string,
): OrchestrationV2ProviderFailure {
  const code = codexErrorInfoCode(errorInfo);
  const failureClass = codexTerminalFailureClass(errorInfo, code);
  return withCodexManagedFailure(
    makeProviderFailure({ message, code, class: failureClass }),
    message,
  );
}

function openCodeV1Failure(
  error:
    | {
        readonly name: "APIError";
        readonly data: {
          readonly message: string;
          readonly statusCode?: number;
          readonly isRetryable: boolean;
          readonly responseBody?: string;
        };
      }
    | {
        readonly name: "ProviderAuthError";
        readonly data: { readonly providerID: string; readonly message: string };
      },
): OrchestrationV2ProviderFailure {
  return openCodeSessionErrorFailure({
    type: "session.error",
    properties: { sessionID: "sess-1", error },
  } as Parameters<typeof openCodeSessionErrorFailure>[0]);
}

function openCodeV2Failure(
  error: Parameters<typeof openCode2ExecutionFailure>[0],
): OrchestrationV2ProviderFailure {
  return openCode2ExecutionFailure(error);
}

describe("refusalFailbackDetector: isSafetyRefusalFailure (adapter-produced fixtures)", () => {
  it.each<{
    readonly name: string;
    readonly driver: ProviderDriverKind | null;
    readonly failure: OrchestrationV2ProviderFailure | null;
    readonly expected: boolean;
  }>([
    {
      name: "ClaudeAdapter API 400 content filtering policy block",
      driver: driver("claudeAgent"),
      failure: claudeResultFailure({
        api_error_status: 400,
        terminal_reason: "api_error",
        result:
          'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
      }),
      expected: true,
    },
    {
      name: "ClaudeAdapter API 400 usage policy rejection",
      driver: driver("claudeAgent"),
      failure: claudeResultFailure({
        api_error_status: 400,
        terminal_reason: "api_error",
        result:
          "API Error: 400 Your request was flagged as potentially violating our usage policy.",
      }),
      expected: true,
    },
    {
      name: "ClaudeAdapter error_during_execution content filtering policy",
      driver: driver("claudeAgent"),
      failure: claudeResultFailure({
        subtype: "error_during_execution",
        errors: [
          'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
        ],
      }),
      expected: true,
    },
    {
      name: "CodexAdapter structured content_policy_violation errorInfo",
      driver: driver("codex"),
      failure: codexMappedFailure("content_policy_violation", "Your request was rejected."),
      expected: true,
    },
    {
      name: "CodexAdapter camelCase contentPolicyViolation errorInfo",
      driver: driver("codex"),
      failure: codexMappedFailure("contentPolicyViolation", "Request rejected."),
      expected: true,
    },
    {
      name: "CodexAdapter OpenAI safety system rejection with code other",
      driver: driver("codex"),
      failure: codexMappedFailure(
        "other",
        "Your request was rejected as a result of our safety system. Your prompt may contain text that is not allowed by our safety system.",
      ),
      expected: true,
    },
    {
      name: "CodexAdapter OpenAI limited access for safety reasons",
      driver: driver("codex"),
      failure: codexMappedFailure(
        "badRequest",
        "Invalid prompt: we've limited access to this content for safety reasons.",
      ),
      expected: true,
    },
    {
      name: "CodexAdapter action-qualified cyber-safety classifier block",
      driver: driver("codex"),
      failure: codexMappedFailure(
        "other",
        "This request was blocked by our cyber-safety policy classifier.",
      ),
      expected: true,
    },
    {
      name: "OpenCode v1 session.error proxied Anthropic content filtering policy APIError",
      driver: driver("opencode"),
      failure: openCodeV1Failure({
        name: "APIError",
        data: {
          statusCode: 400,
          isRetryable: false,
          message: "HTTP 400: Output blocked by content filtering policy",
        },
      }),
      expected: true,
    },
    {
      name: "OpenCode v1 session.error proxied OpenAI safety system APIError",
      driver: driver("opencode"),
      failure: openCodeV1Failure({
        name: "APIError",
        data: {
          statusCode: 400,
          isRetryable: false,
          message: "Your request was rejected as a result of our safety system.",
        },
      }),
      expected: true,
    },
    {
      name: "OpenCode v2 session.execution.failed proxied Anthropic refusal (provider.bad-request)",
      driver: driver("opencode"),
      failure: openCodeV2Failure({
        type: "provider.bad-request",
        status: 400,
        message: "Output blocked by content filtering policy",
      }),
      expected: true,
    },
    {
      name: "OpenCode v2 session.execution.failed proxied OpenAI safety refusal (provider.unknown)",
      driver: driver("opencode"),
      failure: openCodeV2Failure({
        type: "provider.unknown",
        status: 400,
        message: "Your request was rejected as a result of our safety system.",
      }),
      expected: true,
    },

    {
      name: "Codex false positive: missing code (code: null) with safety-system text",
      driver: driver("codex"),
      failure: makeProviderFailure({
        class: "provider_error",
        code: null,
        message: "Your request was rejected as a result of our safety system.",
      }),
      expected: false,
    },
    {
      name: "Codex false positive: Invalid schema unknown property content_policy_violation",
      driver: driver("codex"),
      failure: codexMappedFailure(
        "other",
        "Invalid schema: unknown property content_policy_violation",
      ),
      expected: false,
    },
    {
      name: "OpenCode v1 false positive: Invalid schema unknown property content_policy_violation",
      driver: driver("opencode"),
      failure: openCodeV1Failure({
        name: "APIError",
        data: {
          statusCode: 400,
          isRetryable: false,
          message: "Invalid schema: unknown property content_policy_violation",
        },
      }),
      expected: false,
    },
    {
      name: "OpenCode v2 false positive: Invalid schema unknown property content_policy_violation",
      driver: driver("opencode"),
      failure: openCodeV2Failure({
        type: "provider.bad-request",
        status: 400,
        message: "Invalid schema: unknown property content_policy_violation",
      }),
      expected: false,
    },
    {
      name: "Codex false positive: Could not load cyber-safety policy configuration",
      driver: driver("codex"),
      failure: codexMappedFailure("other", "Could not load cyber-safety policy configuration"),
      expected: false,
    },
    {
      name: "OpenCode v1 false positive: ProviderAuthError authenticating to cyber-safety classifier service",
      driver: driver("opencode"),
      failure: openCodeV1Failure({
        name: "ProviderAuthError",
        data: {
          providerID: "openai",
          message: "ProviderAuthError: Failed to authenticate to cyber-safety classifier service",
        },
      }),
      expected: false,
    },
    {
      name: "OpenCode v2 false positive: provider.auth error with safety text",
      driver: driver("opencode"),
      failure: openCodeV2Failure({
        type: "provider.auth",
        status: 401,
        message: "Your request was rejected as a result of our safety system.",
      }),
      expected: false,
    },
    {
      name: "OpenCode v2 false positive: provider.quota mapped to usage_limit",
      driver: driver("opencode"),
      failure: openCodeV2Failure({
        type: "provider.quota",
        status: 429,
        message: "Output blocked by content filtering policy",
      }),
      expected: false,
    },
    {
      name: "OpenCode v1 false positive: APIError 429 mapped to usage_limit",
      driver: driver("opencode"),
      failure: openCodeV1Failure({
        name: "APIError",
        data: {
          statusCode: 429,
          isRetryable: true,
          message: "Output blocked by content filtering policy",
        },
      }),
      expected: false,
    },
    {
      name: "OpenCode v1 false positive: APIError mentioning cyber-safety config without rejecting request",
      driver: driver("opencode"),
      failure: openCodeV1Failure({
        name: "APIError",
        data: {
          statusCode: 500,
          isRetryable: false,
          message: "Failed to authenticate to cyber-safety classifier service",
        },
      }),
      expected: false,
    },
    {
      name: "ACP generic stopReason refusal (grok) is excluded because ACP does not distinguish safety refusals",
      driver: driver("grok"),
      failure: makeProviderFailure({
        message: acpUnfinishedStopMessage("refusal"),
        code: "refusal",
        class: "provider_error",
      }),
      expected: false,
    },
    {
      name: "ACP generic stopReason refusal (acpRegistry) is excluded",
      driver: driver("acpRegistry"),
      failure: makeProviderFailure({
        message: acpUnfinishedStopMessage("refusal"),
        code: "refusal",
        class: "provider_error",
      }),
      expected: false,
    },
    {
      name: "Antigravity QUOTA_EXHAUSTED mapped by AntigravityTurnOutcome",
      driver: driver("antigravity"),
      failure: makeProviderFailure({
        class: "usage_limit",
        code: "QUOTA_EXHAUSTED",
        retryable: true,
        message: "You have reached your Antigravity quota for this period.",
      }),
      expected: false,
    },
    {
      name: "Antigravity raw ACP stopReason refusal (maps QUOTA_EXHAUSTED to refusal)",
      driver: driver("antigravity"),
      failure: makeProviderFailure({
        class: "provider_error",
        code: "refusal",
        message: acpUnfinishedStopMessage("refusal"),
      }),
      expected: false,
    },
    {
      name: "Claude generic HTTP 400 bad request",
      driver: driver("claudeAgent"),
      failure: claudeResultFailure({
        api_error_status: 400,
        terminal_reason: "api_error",
        result:
          'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content: Field required"}}',
      }),
      expected: false,
    },
    {
      name: "Claude root bypassPermissions refusal",
      driver: driver("claudeAgent"),
      failure: makeProviderFailure({
        class: "provider_error",
        code: null,
        message:
          "Claude Code exited before it started: --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons",
      }),
      expected: false,
    },
    {
      name: "Claude prompt too long / blocking_limit",
      driver: driver("claudeAgent"),
      failure: claudeResultFailure({
        terminal_reason: "prompt_too_long",
      }),
      expected: false,
    },
    {
      name: "Claude overloaded 529 (retryable)",
      driver: driver("claudeAgent"),
      failure: claudeResultFailure({
        api_error_status: 529,
      }),
      expected: false,
    },
    {
      name: "Codex managed requirements policy rejection",
      driver: driver("codex"),
      failure: codexMappedFailure(
        "other",
        "Codex's managed requirements do not allow `approval_policy` `never`, which this thread's access mode uses.",
      ),
      expected: false,
    },
    {
      name: "Codex usage limit exceeded",
      driver: driver("codex"),
      failure: codexMappedFailure("usageLimitExceeded", "You've hit your usage limit."),
      expected: false,
    },
    {
      name: "Codex transport error",
      driver: driver("codex"),
      failure: codexMappedFailure(
        { responseStreamDisconnected: { httpStatusCode: null } },
        "Stream disconnected before completion.",
      ),
      expected: false,
    },
    {
      name: "Codex generic error mentioning safety in code discussion",
      driver: driver("codex"),
      failure: codexMappedFailure(
        "other",
        "Failed to parse JSON tool call arguments near safetyPolicy.",
      ),
      expected: false,
    },
    {
      name: "Unsupported driver (cursor) returns false conservatively",
      driver: driver("cursor"),
      failure: makeProviderFailure({
        class: "provider_error",
        code: "content_policy_violation",
        message: "Your request was rejected as a result of our safety system.",
      }),
      expected: false,
    },
    {
      name: "Null failure or null driver returns false",
      driver: null,
      failure: null,
      expected: false,
    },
  ])("$name -> $expected", ({ driver: testDriver, failure: testFailure, expected }) => {
    expect(isSafetyRefusalFailure(testDriver, testFailure)).toBe(expected);
  });
});

describe("refusalFailbackDetector: resolveUpstreamVendor", () => {
  it.each<{
    readonly name: string;
    readonly driver: ProviderDriverKind | null;
    readonly model: string;
    readonly provider: Pick<ServerProvider, "models"> | undefined;
    readonly instanceConfig?: Pick<ProviderInstanceConfig, "environment" | "config">;
    readonly expected: string | null;
  }>([
    {
      name: "claudeAgent canonical claude model from non-custom catalog",
      driver: driver("claudeAgent"),
      model: "claude-opus-5-5",
      provider: catalog("claude-opus-5-5"),
      expected: "anthropic",
    },
    {
      name: "claudeAgent mismatched proxy model fails closed",
      driver: driver("claudeAgent"),
      model: "gpt-5",
      provider: catalog("gpt-5"),
      expected: null,
    },
    {
      name: "claudeAgent custom model fails closed even with canonical slug",
      driver: driver("claudeAgent"),
      model: "claude-opus-5-5",
      provider: catalog("claude-opus-5-5", { isCustom: true }),
      expected: null,
    },
    {
      name: "codex canonical gpt model from non-custom catalog",
      driver: driver("codex"),
      model: "gpt-6-astra",
      provider: catalog("gpt-6-astra"),
      expected: "openai",
    },
    {
      name: "codex daybreak model",
      driver: driver("codex"),
      model: "gpt-daybreak-blue-latest",
      provider: catalog("gpt-daybreak-blue-latest"),
      expected: "openai",
    },
    {
      name: "codex o-series model",
      driver: driver("codex"),
      model: "o3-mini",
      provider: catalog("o3-mini"),
      expected: "openai",
    },
    {
      name: "codex codex model",
      driver: driver("codex"),
      model: "codex-mini",
      provider: catalog("codex-mini"),
      expected: "openai",
    },
    {
      name: "codex-latest without provider catalog fails closed",
      driver: driver("codex"),
      model: "codex-latest",
      provider: undefined,
      expected: null,
    },
    {
      name: "canonical model without provider catalog fails closed",
      driver: driver("claudeAgent"),
      model: "claude-opus-5-5",
      provider: undefined,
      expected: null,
    },
    {
      name: "canonical model absent from provider catalog fails closed",
      driver: driver("codex"),
      model: "gpt-6-astra",
      provider: { models: [] },
      expected: null,
    },
    {
      name: "grok canonical model",
      driver: driver("grok"),
      model: "grok-build",
      provider: catalog("grok-build"),
      expected: "xai",
    },
    {
      name: "antigravity gemini model resolves to google",
      driver: driver("antigravity"),
      model: "gemini-4-carbon",
      provider: catalog("gemini-4-carbon"),
      expected: "google",
    },
    {
      name: "antigravity claude-opus-4-6 resolves to anthropic (blocks Anthropic->Anthropic)",
      driver: driver("antigravity"),
      model: "claude-opus-4-6",
      provider: catalog("claude-opus-4-6"),
      expected: "anthropic",
    },
    {
      name: "antigravity default alias fails closed",
      driver: driver("antigravity"),
      model: "antigravity-default",
      provider: catalog("antigravity-default"),
      expected: null,
    },
    {
      name: "opencode anthropic/claude-*",
      driver: driver("opencode"),
      model: "anthropic/claude-opus-5-5",
      provider: catalog("anthropic/claude-opus-5-5"),
      expected: "anthropic",
    },
    {
      name: "opencode openai/gpt-*",
      driver: driver("opencode"),
      model: "openai/gpt-5",
      provider: catalog("openai/gpt-5"),
      expected: "openai",
    },
    {
      name: "opencode x-ai/grok-*",
      driver: driver("opencode"),
      model: "x-ai/grok-4",
      provider: catalog("x-ai/grok-4"),
      expected: "xai",
    },
    {
      name: "opencode custom provider id uni/medium-gpt fails closed",
      driver: driver("opencode"),
      model: "uni/medium-gpt",
      provider: catalog("uni/medium-gpt"),
      expected: null,
    },
    {
      name: "opencode custom provider id uni/gpt-5 fails closed",
      driver: driver("opencode"),
      model: "uni/gpt-5",
      provider: catalog("uni/gpt-5"),
      expected: null,
    },
    {
      name: "opencode mismatched prefix openai/claude-opus-4-6 fails closed",
      driver: driver("opencode"),
      model: "openai/claude-opus-4-6",
      provider: catalog("openai/claude-opus-4-6"),
      expected: null,
    },
    {
      name: "opencode unknown gateway openrouter/anthropic/claude-sonnet-4-6 fails closed",
      driver: driver("opencode"),
      model: "openrouter/anthropic/claude-sonnet-4-6",
      provider: catalog("openrouter/anthropic/claude-sonnet-4-6"),
      expected: null,
    },
    {
      name: "opencode openrouter/auto fails closed",
      driver: driver("opencode"),
      model: "openrouter/auto",
      provider: catalog("openrouter/auto"),
      expected: null,
    },
    {
      name: "opencode opencode/big-pickle fails closed",
      driver: driver("opencode"),
      model: "opencode/big-pickle",
      provider: catalog("opencode/big-pickle"),
      expected: null,
    },
    {
      name: "cursor openai/gpt-5",
      driver: driver("cursor"),
      model: "openai/gpt-5",
      provider: catalog("openai/gpt-5"),
      expected: "openai",
    },
    {
      name: "cursor claude-opus-4-8 resolves to anthropic",
      driver: driver("cursor"),
      model: "claude-opus-4-8",
      provider: catalog("claude-opus-4-8"),
      expected: "anthropic",
    },
    {
      name: "cursor custom model gpt-5-my-local-alias (isCustom: true) fails closed",
      driver: driver("cursor"),
      model: "gpt-5-my-local-alias",
      provider: catalog("gpt-5-my-local-alias", { isCustom: true }),
      expected: null,
    },
    {
      name: "cursor auto fails closed",
      driver: driver("cursor"),
      model: "auto",
      provider: catalog("auto"),
      expected: null,
    },
    {
      name: "cursor composer-2.5 fails closed",
      driver: driver("cursor"),
      model: "composer-2.5",
      provider: catalog("composer-2.5"),
      expected: null,
    },
    {
      name: "pi default fails closed",
      driver: driver("pi"),
      model: "default",
      provider: catalog("default"),
      expected: null,
    },
    {
      name: "pi custom prefix deepseek/deepseek-r1 fails closed",
      driver: driver("pi"),
      model: "deepseek/deepseek-r1",
      provider: catalog("deepseek/deepseek-r1"),
      expected: null,
    },
    {
      name: "catalog alias fails closed even when target slug is canonical",
      driver: driver("cursor"),
      model: "opus-4.6",
      provider: catalog("claude-opus-4-6", { aliases: ["opus-4.6"] }),
      expected: null,
    },
    {
      name: "claudeAgent with ANTHROPIC_BASE_URL override fails closed",
      driver: driver("claudeAgent"),
      model: "claude-opus-5-5",
      provider: catalog("claude-opus-5-5"),
      instanceConfig: {
        environment: [
          {
            name: ProviderInstanceEnvironmentVariableName.make("ANTHROPIC_BASE_URL"),
            value: "https://proxy.example.com",
            sensitive: false,
          },
        ],
      },
      expected: null,
    },
    {
      name: "codex with OPENAI_BASE_URL override fails closed",
      driver: driver("codex"),
      model: "gpt-6-astra",
      provider: catalog("gpt-6-astra"),
      instanceConfig: {
        environment: [
          {
            name: ProviderInstanceEnvironmentVariableName.make("OPENAI_BASE_URL"),
            value: "https://gateway.example.com/v1",
            sensitive: false,
          },
        ],
      },
      expected: null,
    },
    {
      name: "claudeAgent with CLAUDE_CODE_USE_BEDROCK=1 fails closed",
      driver: driver("claudeAgent"),
      model: "claude-opus-5-5",
      provider: catalog("claude-opus-5-5"),
      instanceConfig: {
        environment: [
          {
            name: ProviderInstanceEnvironmentVariableName.make("CLAUDE_CODE_USE_BEDROCK"),
            value: "1",
            sensitive: false,
          },
        ],
      },
      expected: null,
    },
    {
      name: "cursor with config.apiEndpoint override fails closed",
      driver: driver("cursor"),
      model: "openai/gpt-5",
      provider: catalog("openai/gpt-5"),
      instanceConfig: {
        config: { apiEndpoint: "https://cursor-proxy.example.com" },
      },
      expected: null,
    },
    {
      name: "opencode with config.gateway override fails closed",
      driver: driver("opencode"),
      model: "openai/gpt-5",
      provider: catalog("openai/gpt-5"),
      instanceConfig: {
        config: { gateway: "https://ai-gateway.example.com" },
      },
      expected: null,
    },
    {
      name: "opencode with benign local config.serverUrl still resolves openai",
      driver: driver("opencode"),
      model: "openai/gpt-5",
      provider: catalog("openai/gpt-5"),
      instanceConfig: {
        config: { serverUrl: "http://127.0.0.1:4096" },
      },
      expected: "openai",
    },
    {
      name: "unknown driver fails closed",
      driver: null,
      model: "openai/gpt-5",
      provider: catalog("openai/gpt-5"),
      expected: null,
    },
  ])("$name -> $expected", ({ driver: testDriver, model, provider, instanceConfig, expected }) => {
    expect(resolveUpstreamVendor(testDriver, model, provider, instanceConfig)).toBe(expected);
  });
});
