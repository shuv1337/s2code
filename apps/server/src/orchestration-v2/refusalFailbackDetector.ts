import type { OrchestrationV2ProviderFailure, ProviderDriverKind } from "@t3tools/contracts";

const SINGLE_VENDOR_DRIVERS: Readonly<Record<string, string>> = {
  claudeAgent: "anthropic",
  codex: "openai",
  grok: "xai",
  antigravity: "google",
};

const MULTI_VENDOR_DRIVERS = new Set<string>([
  "opencode",
  "cursor",
  "pi",
  "kiro",
  "muse",
  "fx",
  "acpRegistry",
]);

const VENDOR_ALIASES: Readonly<Record<string, string>> = {
  anthropic: "anthropic",
  claude: "anthropic",
  openai: "openai",
  "openai-codex": "openai",
  codex: "openai",
  xai: "xai",
  "x-ai": "xai",
  grok: "xai",
  google: "google",
  "google-ai": "google",
  "google-vertex": "google",
  gemini: "google",
  antigravity: "google",
};

const AGGREGATOR_PREFIXES = new Set<string>([
  "openrouter",
  "bedrock",
  "amazon-bedrock",
  "vertex",
  "azure",
  "github-copilot",
]);

const INDETERMINATE_VENDOR_PREFIXES = new Set<string>([
  "auto",
  "default",
  "opencode",
  "cursor",
  "local",
  "custom",
  "internal",
  "unknown",
]);

const VENDOR_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

function normalizeVendorToken(token: string): string | null {
  const lowered = token.trim().toLowerCase();
  if (lowered.length === 0 || INDETERMINATE_VENDOR_PREFIXES.has(lowered)) {
    return null;
  }
  const canonical = VENDOR_ALIASES[lowered];
  if (canonical !== undefined) return canonical;
  return VENDOR_SEGMENT_PATTERN.test(lowered) ? lowered : null;
}

/**
 * Resolves the canonical upstream model vendor for a (driver, model) pair.
 * Single-vendor drivers resolve from the driver kind; multi-vendor drivers require an explicit
 * `vendor/` model prefix (unwrapping one aggregator hop such as `openrouter/anthropic/...`).
 * Returns `null` whenever the upstream vendor cannot be determined conservatively.
 */
export function resolveUpstreamVendor(
  driver: ProviderDriverKind | null,
  model: string,
): string | null {
  if (driver === null) return null;
  const singleVendor = SINGLE_VENDOR_DRIVERS[driver];
  if (singleVendor !== undefined) return singleVendor;
  if (!MULTI_VENDOR_DRIVERS.has(driver)) return null;

  const trimmed = model.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) return null;

  const first = trimmed.slice(0, slashIndex).trim().toLowerCase();
  const rest = trimmed.slice(slashIndex + 1).trim();
  if (rest.length === 0) return null;

  if (AGGREGATOR_PREFIXES.has(first)) {
    const nestedSlash = rest.indexOf("/");
    if (nestedSlash <= 0 || nestedSlash === rest.length - 1) return null;
    const nested = rest.slice(0, nestedSlash).trim().toLowerCase();
    if (AGGREGATOR_PREFIXES.has(nested)) return null;
    return normalizeVendorToken(nested);
  }
  return normalizeVendorToken(first);
}

function normalizeErrorCode(code: string | null | undefined): string | null {
  if (code == null) return null;
  const trimmed = code.trim();
  if (trimmed.length === 0) return null;
  return trimmed
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/[-\s]+/gu, "_")
    .toLowerCase();
}

const CLAUDE_ROOT_REFUSAL_HINT = /--dangerously-skip-permissions|root\/sudo privileges/iu;

const CLAUDE_API_SAFETY_CODES = new Set<string>([
  "api_error_400",
  "api_error",
  "sdk_result_error",
  "error_during_execution",
]);

const CLAUDE_SAFETY_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\boutput blocked by content filtering policy\b/iu,
  /\b(?:flagged|blocked|rejected)\b[^.\n]{0,60}\b(?:usage policy|acceptable use policy|content filtering policy|safety (?:policy|classifier|filter))\b/iu,
  /\bviolat(?:e|es|ing)\s+(?:our\s+|anthropic'?s\s+)?(?:usage|acceptable use|safety)\s+polic(?:y|ies)\b/iu,
];

const CODEX_EXPLICIT_REFUSAL_CODES = new Set<string>([
  "content_policy_violation",
  "content_filter",
  "safety_violation",
  "policy_violation",
  "cyber_policy_violation",
  "refusal",
]);

const CODEX_GENERIC_REQUEST_CODES = new Set<string>([
  "other",
  "bad_request",
  "invalid_request",
  "invalid_request_error",
  "response_too_many_failed_attempts",
]);

const CODEX_MANAGED_REQUIREMENT_HINT =
  /managed requirements do not allow|\b(?:approval_policy|sandbox_mode)\b/iu;

const CODEX_SAFETY_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\brejected as a result of our safety system\b/iu,
  /\blimited access to this content for safety reasons\b/iu,
  /\bcontent[_ ]policy[_ ]violation\b/iu,
  /\b(?:flagged|blocked|rejected)\b[^.\n]{0,60}\b(?:usage polic(?:y|ies)|content (?:policy|management policy|filter)|cyber[- ]?safety|safety (?:policy|classifier|system))\b/iu,
  /\bviolat(?:e|es|ing)\s+(?:our\s+|openai'?s\s+)?(?:usage|content|safety)\s+polic(?:y|ies)\b/iu,
  /\bcyber[- ]?safety\s+(?:policy|classifier|filter|check)\b/iu,
];

const ACP_SAFETY_REFUSAL_DRIVERS = new Set<string>(["grok", "kiro", "fx", "acpRegistry"]);

const OPENCODE_EXPLICIT_REFUSAL_CODES = new Set<string>([
  ...CODEX_EXPLICIT_REFUSAL_CODES,
  "prohibited_content",
]);

const OPENCODE_SAFETY_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  ...CLAUDE_SAFETY_MESSAGE_PATTERNS,
  ...CODEX_SAFETY_MESSAGE_PATTERNS,
  /\bPROHIBITED_CONTENT\b/u,
];

/**
 * Conservative, provider-specific classifier over the persisted root provider failure.
 * Inspects only the structured failure (`class`, `code`, `retryable`, `message`)—never assistant
 * prose. Antigravity is excluded because its agent maps `QUOTA_EXHAUSTED` to ACP `refusal`.
 */
export function isSafetyRefusalFailure(
  driver: ProviderDriverKind | null,
  failure: OrchestrationV2ProviderFailure | null,
): boolean {
  if (driver === null || failure === null) return false;
  if (failure.class !== "provider_error" || failure.retryable === true) return false;

  const code = normalizeErrorCode(failure.code);
  const message = failure.message;

  if (driver === "antigravity") {
    return false;
  }

  if (driver === "claudeAgent") {
    if (CLAUDE_ROOT_REFUSAL_HINT.test(message)) return false;
    if (code === "refusal") return true;
    if (code !== null && !CLAUDE_API_SAFETY_CODES.has(code)) return false;
    return CLAUDE_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  if (driver === "codex") {
    if (CODEX_MANAGED_REQUIREMENT_HINT.test(message)) return false;
    if (code !== null && CODEX_EXPLICIT_REFUSAL_CODES.has(code)) return true;
    if (code !== null && !CODEX_GENERIC_REQUEST_CODES.has(code)) return false;
    return CODEX_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  if (ACP_SAFETY_REFUSAL_DRIVERS.has(driver)) {
    return code === "refusal";
  }

  if (driver === "opencode") {
    if (code !== null && OPENCODE_EXPLICIT_REFUSAL_CODES.has(code)) return true;
    return OPENCODE_SAFETY_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  return false;
}
