import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  type OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import type { ProjectionRecords } from "./ProjectionStore.ts";

export type VerifiedVendor = "anthropic" | "openai" | "google" | "xai";

export const REFUSAL_FAILBACK_MAX_AGE_MS = 10 * 60 * 1000;

const SINGLE_VENDOR_DRIVERS: Readonly<Record<string, VerifiedVendor>> = {
  claudeAgent: "anthropic",
  codex: "openai",
  grok: "xai",
};

const PREFIX_REQUIRED_DRIVERS = new Set<string>(["opencode", "pi"]);

const VERIFIED_PREFIX_VENDORS: Readonly<Record<string, VerifiedVendor>> = {
  anthropic: "anthropic",
  openai: "openai",
  "openai-codex": "openai",
  google: "google",
  "google-ai": "google",
  "google-vertex": "google",
  xai: "xai",
  "x-ai": "xai",
};

const CANONICAL_MODEL_VENDORS: ReadonlyArray<readonly [RegExp, VerifiedVendor]> = [
  [/^claude-(?:opus|sonnet|haiku|fable|\d)/iu, "anthropic"],
  [/^(?:gpt-\d|gpt-daybreak-|o[1-9](?:[-.]|$)|codex(?:[-.]|$)|chatgpt-)/iu, "openai"],
  [/^gemini-(?:\d|pro\b|flash\b|ultra\b|exp\b)/iu, "google"],
  [/^grok-(?:\d|build\b|code\b|mini\b|fast\b|beta\b)/iu, "xai"],
];

const ENDPOINT_ENV_VAR_PATTERN =
  /(?:^|_)(?:BASE_URL|API_BASE|API_URL|ENDPOINT|GATEWAY(?:_URL)?|PROXY_URL|OLLAMA_HOST)$/iu;

const CLOUD_BACKEND_FLAG_PATTERN = /^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)$/iu;

const ENDPOINT_CONFIG_KEY_PATTERN =
  /^(?:baseUrl|baseURL|base_url|apiBase|apiBaseUrl|api_base_url|endpoint|apiEndpoint|api_endpoint|gateway|gatewayUrl|gateway_url|proxyUrl|proxy_url|customEndpoint)$/iu;

function hasTruthyConfigEndpoint(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasTruthyConfigEndpoint(item, depth + 1));
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (ENDPOINT_CONFIG_KEY_PATTERN.test(key)) {
      if (typeof entry === "string" && entry.trim().length > 0) return true;
      if (typeof entry === "boolean" && entry) return true;
      if (entry !== null && typeof entry === "object" && Object.keys(entry).length > 0) {
        return true;
      }
    }
    if (hasTruthyConfigEndpoint(entry, depth + 1)) return true;
  }
  return false;
}

/**
 * Returns true when an instance's environment or provider config overrides the upstream API base
 * URL, endpoint, cloud backend, or gateway, so vendor identity cannot be assumed from model names.
 */
function hasCustomEndpointOverride(
  instanceConfig: Pick<ProviderInstanceConfig, "environment" | "config"> | undefined,
): boolean {
  if (instanceConfig === undefined) return false;
  if (instanceConfig.environment !== undefined) {
    for (const variable of instanceConfig.environment) {
      const name = variable.name.trim();
      const rawValue = typeof variable.value === "string" ? variable.value.trim() : "<secret>";
      if (rawValue.length === 0) continue;
      if (!/^T3_/iu.test(name) && ENDPOINT_ENV_VAR_PATTERN.test(name)) {
        return true;
      }
      if (
        CLOUD_BACKEND_FLAG_PATTERN.test(name) &&
        rawValue !== "0" &&
        rawValue.toLowerCase() !== "false"
      ) {
        return true;
      }
    }
  }
  return hasTruthyConfigEndpoint(instanceConfig.config);
}

function modelVendorFromCanonicalId(leaf: string): VerifiedVendor | null {
  for (const [pattern, vendor] of CANONICAL_MODEL_VENDORS) {
    if (pattern.test(leaf)) return vendor;
  }
  return null;
}

/**
 * Resolves a verified upstream vendor from a canonical, non-custom provider catalog model.
 * Fails closed (`null`) on missing/custom catalogs, aliases, endpoint/gateway overrides,
 * unknown gateways, custom provider IDs, or driver/prefix mismatches.
 */
export function resolveUpstreamVendor(
  driver: ProviderDriverKind | null,
  model: string,
  provider: Pick<ServerProvider, "models"> | undefined,
  instanceConfig?: Pick<ProviderInstanceConfig, "environment" | "config"> | undefined,
): VerifiedVendor | null {
  if (driver === null || provider === undefined) return null;
  if (hasCustomEndpointOverride(instanceConfig)) return null;
  const trimmed = model.trim();
  if (trimmed.length === 0) return null;

  const catalogEntry = provider.models.find((entry) => entry.slug === trimmed);
  if (catalogEntry === undefined || catalogEntry.isCustom) {
    return null;
  }

  const lowered = catalogEntry.slug.toLowerCase();
  const expectedDriverVendor = SINGLE_VENDOR_DRIVERS[driver];

  if (lowered.includes("/")) {
    const segments = lowered.split("/");
    // Multi-hop gateway prefixes (e.g. `openrouter/anthropic/...`) fail closed.
    if (segments.length !== 2) return null;
    const [prefix, leaf] = segments;
    if (!prefix || !leaf) return null;
    const prefixVendor = VERIFIED_PREFIX_VENDORS[prefix];
    if (prefixVendor === undefined) return null;
    const leafVendor = modelVendorFromCanonicalId(leaf);
    if (leafVendor === null || leafVendor !== prefixVendor) return null;
    if (expectedDriverVendor !== undefined && expectedDriverVendor !== leafVendor) return null;
    return leafVendor;
  }

  if (PREFIX_REQUIRED_DRIVERS.has(driver)) return null;
  const leafVendor = modelVendorFromCanonicalId(lowered);
  if (leafVendor === null) return null;
  if (expectedDriverVendor !== undefined && expectedDriverVendor !== leafVendor) return null;
  return leafVendor;
}

function normalizeErrorCode(code: string | null | undefined): string | null {
  if (code == null) return null;
  const trimmed = code.trim();
  if (trimmed.length === 0) return null;
  return trimmed
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/[-\s]+/gu, "_")
    .toLowerCase();
}

const CLAUDE_ROOT_REFUSAL_HINT = /--dangerously-skip-permissions|root\/sudo privileges/iu;

const CLAUDE_API_SAFETY_CODES = new Set<string>([
  "api_error_400",
  "api_error",
  "error_during_execution",
]);

const CLAUDE_SAFETY_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\boutput blocked by content filtering policy\b/iu,
  /\b(?:this|your)\s+(?:request|prompt|input|content)\s+(?:was|has been)\s+(?:flagged|blocked|rejected)\b[^.\n]{0,80}\b(?:usage policy|acceptable use policy|content filtering policy)\b/iu,
  /\b(?:this|your)\s+(?:request|prompt|input|content)\b[^.\n]{0,40}\bviolat(?:e|es|ing)\s+(?:our|anthropic'?s)\s+(?:usage|acceptable use)\s+policy\b/iu,
];

const CODEX_EXPLICIT_REFUSAL_CODES = new Set<string>([
  "content_policy_violation",
  "content_filter",
  "safety_violation",
  "policy_violation",
  "cyber_policy_violation",
]);

const CODEX_GENERIC_REQUEST_CODES = new Set<string>([
  "other",
  "bad_request",
  "invalid_request",
  "invalid_request_error",
]);

const CODEX_MANAGED_REQUIREMENT_HINT =
  /managed requirements do not allow|\b(?:approval_policy|sandbox_mode)\b/iu;

const CODEX_SAFETY_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\byour request was rejected as a result of our safety system\b/iu,
  /\bwe've limited access to this content for safety reasons\b/iu,
  /\b(?:this|your)\s+(?:request|prompt|input|content)\s+(?:was|has been)\s+(?:flagged|blocked|rejected)\b[^.\n]{0,80}\b(?:usage polic(?:y|ies)|content (?:policy|management policy|filter)|safety (?:policy|classifier|system)|cyber[- ]?safety\s+(?:policy|classifier|filter))\b/iu,
  /\b(?:this|your)\s+(?:request|prompt|input|content)\b[^.\n]{0,40}\bviolat(?:e|es|ing)\s+(?:our|openai'?s)\s+(?:usage|content|safety)\s+polic(?:y|ies)\b/iu,
];

const OPENCODE_API_SAFETY_CODES = new Set<string>([
  "api_error",
  "provider.bad_request",
  "provider.unknown",
]);

const OPENCODE_SAFETY_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  ...CLAUDE_SAFETY_MESSAGE_PATTERNS,
  ...CODEX_SAFETY_MESSAGE_PATTERNS,
];

/**
 * Provider-specific safety-refusal classifier over the persisted root provider failure.
 * Requires non-retryable `provider_error` + non-null structured code (`codex` explicit code or
 * `claudeAgent`/`codex`/`opencode` allowed code + refusal message pattern). Fails closed on null
 * codes, generic ACP `stopReason: "refusal"`, and Antigravity quota refusals.
 */
export function isSafetyRefusalFailure(
  driver: ProviderDriverKind | null,
  failure: OrchestrationV2ProviderFailure | null,
): boolean {
  if (driver === null || failure === null) return false;
  if (failure.class !== "provider_error" || failure.retryable === true) return false;

  const code = normalizeErrorCode(failure.code);
  if (code === null) return false;
  const message = failure.message;

  if (driver === "claudeAgent") {
    if (CLAUDE_ROOT_REFUSAL_HINT.test(message)) return false;
    if (!CLAUDE_API_SAFETY_CODES.has(code)) return false;
    return CLAUDE_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  if (driver === "codex") {
    if (CODEX_MANAGED_REQUIREMENT_HINT.test(message)) return false;
    if (CODEX_EXPLICIT_REFUSAL_CODES.has(code)) return true;
    if (!CODEX_GENERIC_REQUEST_CODES.has(code)) return false;
    return CODEX_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  if (driver === "opencode") {
    if (!OPENCODE_API_SAFETY_CODES.has(code)) return false;
    return OPENCODE_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  return false;
}

/**
 * Serialized dispatch-time revalidation run inside `Orchestrator`'s per-thread lock so concurrent
 * settings changes, staleness, or archive/settle/snooze/provider-switch/follow-up commands cannot
 * race a failback dispatch.
 */
export function refusalFailbackDispatchIssue(
  projection: Pick<
    ProjectionRecords<"runs" | "runtimeRequests">,
    "thread" | "runs" | "runtimeRequests"
  >,
  sourceRunId: RunId,
  now: DateTime.Utc,
  config: {
    readonly settings: Pick<ServerSettingsValue, "refusalFailback">;
    readonly modelSelection: ModelSelection | undefined;
  },
): string | null {
  const { enabled, target, enabledAt } = config.settings.refusalFailback;
  if (!enabled) {
    return "Refusal failback is disabled.";
  }
  if (target === null) {
    return "No refusal failback target is configured.";
  }
  if (config.modelSelection === undefined || !modelSelectionsEqual(config.modelSelection, target)) {
    return "Refusal failback target changed before dispatch.";
  }
  const enabledAtMs = enabledAt === null ? NaN : Date.parse(enabledAt);
  if (!Number.isFinite(enabledAtMs)) {
    return "Refusal failback activation timestamp is missing.";
  }

  const { thread, runs, runtimeRequests } = projection;
  const source = runs.find((candidate) => candidate.id === sourceRunId);
  if (source === undefined || source.status !== "failed") {
    return "Refusal failback source run is no longer failed.";
  }
  if (latestExecutedRun(runs)?.id !== source.id) {
    return "Refusal failback source run is no longer the latest executed run.";
  }
  if (runs.some((candidate) => candidate.ordinal > source.ordinal)) {
    return "A newer run already exists on this thread.";
  }
  if (
    runs.some(
      (candidate) =>
        candidate.status === "preparing" ||
        candidate.status === "starting" ||
        candidate.status === "running" ||
        candidate.status === "waiting" ||
        candidate.status === "queued",
    )
  ) {
    return "Another run is already active or queued on this thread.";
  }
  if (source.delegatedTaskId !== undefined || isDelegatedAppThread(thread)) {
    return "Delegated runs and subagent threads do not fail back.";
  }
  if (source.failoverChainId !== undefined) {
    return "Run is already part of a failover or failback chain.";
  }
  if (source.freshContext === true) {
    return "Fresh-context runs do not fail back.";
  }
  const failedAtMs = source.completedAt ? DateTime.toEpochMillis(source.completedAt) : NaN;
  if (!Number.isFinite(failedAtMs) || failedAtMs < enabledAtMs) {
    return "Refused run completed before refusal failback was enabled for this target.";
  }
  if (DateTime.toEpochMillis(now) - failedAtMs > REFUSAL_FAILBACK_MAX_AGE_MS) {
    return "Refused run is stale; skipping failback.";
  }
  if (thread.providerInstanceId !== source.providerInstanceId) {
    return "Thread has already moved to another provider instance.";
  }
  if (thread.archivedAt !== null || thread.deletedAt !== null) {
    return "Thread is archived or deleted.";
  }
  if (thread.settledOverride === "settled") {
    return "Thread is settled.";
  }
  if (
    thread.snoozedUntil != null &&
    DateTime.toEpochMillis(thread.snoozedUntil) > DateTime.toEpochMillis(now)
  ) {
    return "Thread is snoozed.";
  }
  if (runtimeRequests.some((request) => request.status === "pending")) {
    return "Thread has a pending runtime request.";
  }
  return null;
}
