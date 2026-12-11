import { ProviderDriverKind, type OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isSafetyRefusalFailure, resolveUpstreamVendor } from "./refusalFailbackDetector.ts";

const driver = (kind: string) => ProviderDriverKind.make(kind);

const failure = (
  overrides: Partial<OrchestrationV2ProviderFailure> & {
    readonly message: string;
  },
): OrchestrationV2ProviderFailure => ({
  class: "provider_error",
  code: null,
  retryable: null,
  ...overrides,
});

describe("refusalFailbackDetector: isSafetyRefusalFailure", () => {
  it.each<{
    readonly name: string;
    readonly driver: ProviderDriverKind | null;
    readonly failure: OrchestrationV2ProviderFailure | null;
    readonly expected: boolean;
  }>([
    {
      name: "ClaudeAdapterV2 API 400 content filtering policy block",
      driver: driver("claudeAgent"),
      failure: failure({
        class: "provider_error",
        code: "api_error_400",
        message:
          'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
      }),
      expected: true,
    },
    {
      name: "ClaudeAdapterV2 usage policy classifier rejection",
      driver: driver("claudeAgent"),
      failure: failure({
        class: "provider_error",
        code: "api_error_400",
        message:
          "API Error: 400 Your request was flagged as potentially violating our usage policy.",
      }),
      expected: true,
    },
    {
      name: "ClaudeAdapterV2 typed refusal stop/terminal code",
      driver: driver("claudeAgent"),
      failure: failure({
        class: "provider_error",
        code: "refusal",
        message: "Claude refused this request.",
      }),
      expected: true,
    },
    {
      name: "CodexAdapterV2 structured content_policy_violation errorInfo",
      driver: driver("codex"),
      failure: failure({
        class: "provider_error",
        code: "content_policy_violation",
        message: "Your request was rejected.",
      }),
      expected: true,
    },
    {
      name: "CodexAdapterV2 camelCase contentPolicyViolation errorInfo",
      driver: driver("codex"),
      failure: failure({
        class: "provider_error",
        code: "contentPolicyViolation",
        message: "Request rejected.",
      }),
      expected: true,
    },
    {
      name: "CodexAdapterV2 OpenAI safety system rejection with code other",
      driver: driver("codex"),
      failure: failure({
        class: "provider_error",
        code: "other",
        message:
          "Your request was rejected as a result of our safety system. Your prompt may contain text that is not allowed by our safety system.",
      }),
      expected: true,
    },
    {
      name: "CodexAdapterV2 OpenAI limited access for safety reasons",
      driver: driver("codex"),
      failure: failure({
        class: "provider_error",
        code: "badRequest",
        message: "Invalid prompt: we've limited access to this content for safety reasons.",
      }),
      expected: true,
    },
    {
      name: "CodexAdapterV2 cyber-safety policy classifier block",
      driver: driver("codex"),
      failure: failure({
        class: "provider_error",
        code: "other",
        message: "This request was blocked by our cyber-safety policy classifier.",
      }),
      expected: true,
    },
    {
      name: "Grok ACP stopReason refusal (provider-acp stopReasonFailure shape)",
      driver: driver("grok"),
      failure: failure({
        class: "provider_error",
        code: "refusal",
        message:
          "The agent refused this request. The agent's next turn won't include this message or its reply.",
      }),
      expected: true,
    },
    {
      name: "ACP registry stopReason refusal",
      driver: driver("acpRegistry"),
      failure: failure({
        class: "provider_error",
        code: "refusal",
        message:
          "The agent refused this request. The agent's next turn won't include this message or its reply.",
      }),
      expected: true,
    },
    {
      name: "OpenCode proxied Anthropic content filtering policy APIError",
      driver: driver("opencode"),
      failure: failure({
        class: "provider_error",
        code: "APIError",
        message: "HTTP 400: Output blocked by content filtering policy",
      }),
      expected: true,
    },
    {
      name: "OpenCode proxied OpenAI safety system APIError",
      driver: driver("opencode"),
      failure: failure({
        class: "provider_error",
        code: "APIError",
        message: "Your request was rejected as a result of our safety system.",
      }),
      expected: true,
    },
    {
      name: "OpenCode proxied Gemini PROHIBITED_CONTENT APIError",
      driver: driver("opencode"),
      failure: failure({
        class: "provider_error",
        code: "APIError",
        message: "Generation stopped: PROHIBITED_CONTENT",
      }),
      expected: true,
    },

    {
      name: "Antigravity QUOTA_EXHAUSTED mapped by AntigravityTurnOutcome",
      driver: driver("antigravity"),
      failure: failure({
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
      failure: failure({
        class: "provider_error",
        code: "refusal",
        message:
          "The agent refused this request. The agent's next turn won't include this message or its reply.",
      }),
      expected: false,
    },

    {
      name: "Claude generic HTTP 400 bad request",
      driver: driver("claudeAgent"),
      failure: failure({
        class: "provider_error",
        code: "api_error_400",
        message:
          'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content: Field required"}}',
      }),
      expected: false,
    },
    {
      name: "Claude root bypassPermissions refusal (not a safety classifier)",
      driver: driver("claudeAgent"),
      failure: failure({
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
      failure: failure({
        class: "provider_error",
        code: "prompt_too_long",
        message:
          "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.",
      }),
      expected: false,
    },
    {
      name: "Claude overloaded 529 (retryable)",
      driver: driver("claudeAgent"),
      failure: failure({
        class: "provider_error",
        code: "api_error_529",
        retryable: true,
        message: "Claude API is overloaded (529). Try again shortly.",
      }),
      expected: false,
    },
    {
      name: "Codex managed requirements policy rejection (not a model refusal)",
      driver: driver("codex"),
      failure: failure({
        class: "provider_error",
        code: "other",
        message:
          "Codex's managed requirements do not allow `approval_policy` `never`, which this thread's access mode uses.",
      }),
      expected: false,
    },
    {
      name: "Codex usage limit exceeded",
      driver: driver("codex"),
      failure: failure({
        class: "usage_limit",
        code: "usageLimitExceeded",
        retryable: false,
        message: "You've hit your usage limit.",
      }),
      expected: false,
    },
    {
      name: "Codex transport error",
      driver: driver("codex"),
      failure: failure({
        class: "transport_error",
        code: "responseStreamDisconnected",
        message: "Stream disconnected before completion.",
      }),
      expected: false,
    },
    {
      name: "Codex generic error mentioning safety in code discussion",
      driver: driver("codex"),
      failure: failure({
        class: "provider_error",
        code: "other",
        message: "Failed to parse JSON tool call arguments near safetyPolicy.",
      }),
      expected: false,
    },
    {
      name: "ACP max_tokens stop reason",
      driver: driver("grok"),
      failure: failure({
        class: "provider_error",
        code: "max_tokens",
        message: "The agent stopped because its reply reached the output token limit.",
      }),
      expected: false,
    },
    {
      name: "Unsupported drivers (cursor, pi, muse) return false conservatively",
      driver: driver("cursor"),
      failure: failure({
        class: "provider_error",
        code: "refusal",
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
    readonly expected: string | null;
  }>([
    {
      name: "claudeAgent single-vendor",
      driver: driver("claudeAgent"),
      model: "claude-opus-5-5",
      expected: "anthropic",
    },
    {
      name: "codex single-vendor",
      driver: driver("codex"),
      model: "gpt-6-astra",
      expected: "openai",
    },
    { name: "grok single-vendor", driver: driver("grok"), model: "grok-build", expected: "xai" },
    {
      name: "antigravity single-vendor",
      driver: driver("antigravity"),
      model: "gemini-4-carbon",
      expected: "google",
    },
    {
      name: "opencode anthropic prefix",
      driver: driver("opencode"),
      model: "anthropic/claude-opus-5-5",
      expected: "anthropic",
    },
    {
      name: "opencode openai prefix",
      driver: driver("opencode"),
      model: "openai/gpt-5",
      expected: "openai",
    },
    {
      name: "opencode x-ai alias",
      driver: driver("opencode"),
      model: "x-ai/grok-4",
      expected: "xai",
    },
    {
      name: "opencode openrouter nested vendor",
      driver: driver("opencode"),
      model: "openrouter/anthropic/claude-sonnet-4-6",
      expected: "anthropic",
    },
    {
      name: "opencode openrouter without inner vendor is indeterminate",
      driver: driver("opencode"),
      model: "openrouter/auto",
      expected: null,
    },
    {
      name: "opencode router prefix is indeterminate",
      driver: driver("opencode"),
      model: "opencode/big-pickle",
      expected: null,
    },
    {
      name: "cursor explicit vendor prefix",
      driver: driver("cursor"),
      model: "openai/gpt-5",
      expected: "openai",
    },
    {
      name: "cursor unprefixed model is indeterminate",
      driver: driver("cursor"),
      model: "claude-opus-4-8",
      expected: null,
    },
    {
      name: "cursor auto is indeterminate",
      driver: driver("cursor"),
      model: "auto",
      expected: null,
    },
    { name: "pi default is indeterminate", driver: driver("pi"), model: "default", expected: null },
    {
      name: "pi prefixed vendor",
      driver: driver("pi"),
      model: "deepseek/deepseek-r1",
      expected: "deepseek",
    },
    {
      name: "unknown driver is indeterminate",
      driver: null,
      model: "openai/gpt-5",
      expected: null,
    },
  ])("$name -> $expected", ({ driver: testDriver, model, expected }) => {
    expect(resolveUpstreamVendor(testDriver, model)).toBe(expected);
  });
});
