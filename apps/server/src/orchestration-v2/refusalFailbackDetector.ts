import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  type OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import type { ProjectionRecords } from "./ProjectionStore.ts";

export const REFUSAL_FAILBACK_MAX_AGE_MS = 10 * 60 * 1000;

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
  if (thread.modelSelection.model !== source.modelSelection.model) {
    return "Thread model changed from the refusing model.";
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
