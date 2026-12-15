/** Interactive threads skip proactive compaction of caches shorter than this (5m API-key caches). */
export const IDLE_COMPACTION_MIN_PROACTIVE_TTL_MS = 15 * 60_000;
/** A proactive compaction this close to expiry would land on a cold cache, so it is skipped. */
export const IDLE_COMPACTION_WARM_MARGIN_MS = 45_000;
/** Time before expiry to start, so the session can resume and compact while the cache is warm. */
export const IDLE_COMPACTION_LEAD_MS = 2 * 60_000;

// A typed `/compact`, with or without instructions, is already the compaction.
export const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;

// Claude's 1h cache plus slack.
const CLAUDE_ON_RETURN_FALLBACK_TTL_MS = 70 * 60_000;
const ANTHROPIC_PROVIDER_PATTERN = /(?:^|\/)anthropic\//i;
// Matched against the model component only, so a provider named `claude-proxy` does not count.
const CLAUDE_MODEL_PATTERN = /(?:^|\.)(?:claude|opus|sonnet|haiku)(?:$|[-._0-9])/i;

export interface IdleCompactionSupport {
  /** Compacts shortly before the prompt cache expires. */
  readonly proactive: boolean;
  /** Offers to compact before the next send once the cache has gone cold. */
  readonly onReturn: boolean;
  /** How long after the last usage the cache counts as cold when the provider reports no TTL. */
  readonly onReturnFallbackTtlMs: (model: string | null | undefined) => number | null;
}

const UNSUPPORTED: IdleCompactionSupport = {
  proactive: false,
  onReturn: false,
  onReturnFallbackTtlMs: () => null,
};

/** Whether an OpenCode model, as `provider/model` or OpenCode's model ref, is an Anthropic route. */
export function isAnthropicOpenCodeModel(
  model: string | { readonly providerID: string; readonly id: string } | null | undefined,
): boolean {
  if (model == null) return false;
  const ref = typeof model === "string" ? model : `${model.providerID}/${model.id}`;
  return (
    ANTHROPIC_PROVIDER_PATTERN.test(ref) ||
    CLAUDE_MODEL_PATTERN.test(ref.slice(ref.lastIndexOf("/") + 1))
  );
}

/** Only Anthropic routes have a known cache lifetime; other OpenCode routes stay unsupported. */
const openCodeOnReturnFallbackTtlMs = (model: string | null | undefined): number | null =>
  isAnthropicOpenCodeModel(model) ? CLAUDE_ON_RETURN_FALLBACK_TTL_MS : null;

export function driverIdleCompactionSupport(
  driver: string | null | undefined,
): IdleCompactionSupport {
  switch (driver) {
    case "claudeAgent":
      return {
        proactive: true,
        onReturn: true,
        onReturnFallbackTtlMs: () => CLAUDE_ON_RETURN_FALLBACK_TTL_MS,
      };
    case "opencode":
      return {
        // Only fires when the adapter reports a cache expiry, which it limits to Anthropic routes.
        proactive: true,
        onReturn: true,
        onReturnFallbackTtlMs: openCodeOnReturnFallbackTtlMs,
      };
    default:
      return UNSUPPORTED;
  }
}

/** OpenCode compacts with the thread's current model, so it must still be the cached Claude route. */
export const keepsIdleCompactionModel = (
  driver: string | null | undefined,
  currentModel: string,
  cachedModel: string | undefined,
): boolean =>
  driver !== "opencode" || (currentModel === cachedModel && isAnthropicOpenCodeModel(currentModel));

export const supportsProactiveIdleCompaction = (driver: string | null | undefined): boolean =>
  driverIdleCompactionSupport(driver).proactive;
