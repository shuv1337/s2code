import {
  isDelegatedAppThread,
  type ModelSelection,
  type OrchestrationV2ProviderFailure,
  type ProviderDriverKind,
  type RunId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import type { ProjectionRecords } from "./ProjectionStore.ts";

export type VerifiedVendor = "anthropic" | "openai" | "google" | "xai";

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

function modelVendorFromCanonicalId(leaf: string): VerifiedVendor | null {
  for (const [pattern, vendor] of CANONICAL_MODEL_VENDORS) {
    if (pattern.test(leaf)) return vendor;
  }
  return null;
}

/**
 * Resolves a `(driver, model, provider)` tuple to a verified upstream vendor (`anthropic`,
 * `openai`, `google`, `xai`) backed by a canonical, non-custom provider catalog model entry.
 * Fails closed (`null`) when catalog evidence is missing, the model is custom or an alias,
 * uses an unknown gateway or custom provider ID, or mismatches the driver/prefix vendor.
 */
export function resolveUpstreamVendor(
  driver: ProviderDriverKind | null,
  model: string,
  provider: Pick<ServerProvider, "models"> | undefined,
): VerifiedVendor | null {
  if (driver === null || provider === undefined) return null;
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
 * Conservative, provider-specific classifier over the persisted root provider failure.
 * Only supports drivers whose adapter failure mapping surfaces a verified API safety refusal
 * (`claudeAgent`, `codex`, `opencode`). Generic ACP `stopReason: "refusal"` and Antigravity
 * quota refusals always return `false`.
 */
export function isSafetyRefusalFailure(
  driver: ProviderDriverKind | null,
  failure: OrchestrationV2ProviderFailure | null,
): boolean {
  if (driver === null || failure === null) return false;
  if (failure.class !== "provider_error" || failure.retryable === true) return false;

  const code = normalizeErrorCode(failure.code);
  const message = failure.message;

  if (driver === "claudeAgent") {
    if (CLAUDE_ROOT_REFUSAL_HINT.test(message)) return false;
    if (code === null || !CLAUDE_API_SAFETY_CODES.has(code)) return false;
    return CLAUDE_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  if (driver === "codex") {
    if (CODEX_MANAGED_REQUIREMENT_HINT.test(message)) return false;
    if (code !== null && CODEX_EXPLICIT_REFUSAL_CODES.has(code)) return true;
    if (code !== null && !CODEX_GENERIC_REQUEST_CODES.has(code)) return false;
    return CODEX_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  if (driver === "opencode") {
    if (code === null || !OPENCODE_API_SAFETY_CODES.has(code)) return false;
    return OPENCODE_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  return false;
}

/**
 * Serialized dispatch-time revalidation run inside `Orchestrator`'s per-thread lock so concurrent
 * settings changes or archive/settle/snooze/provider-switch/follow-up commands cannot race a
 * failback dispatch.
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
