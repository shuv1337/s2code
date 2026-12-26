import type { ServerProvider } from "@t3tools/contracts/server";

const DATED_SNAPSHOT = /-\d{8}$/u;
// Some agents report the model they ran with the effort level appended, as in `gemini-4-neon-low`.
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/u;

// Drivers with no bundled catalog, whose model lists come from the vendor. OpenCode, Pi, fx,
// and ACP agents list the user's own configuration.
const VENDOR_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["cursor", "grok", "kiro", "muse"]);

// Claude sign-ins that reach the models through a cloud deployment or a gateway.
export const CLAUDE_INDIRECT_AUTH: ReadonlySet<string> = new Set(["bedrock", "cloudProvider"]);

// Codex, Claude and Antigravity list the vendor's own models only when the account signs in to
// the vendor itself. Through a gateway, a cloud deployment or an enterprise tenant the list can
// hold names their owner chose. A sign-in with no type is unknown, so it is not trusted. A direct
// sign-in can list early-access models, and those names are reported.
const SIGNS_IN_TO_VENDOR: Readonly<Record<string, (type: string | undefined) => boolean>> = {
  antigravity: (type) => type === "oauth-personal" || type === "gemini-api-key",
  codex: (type) => type === "chatgpt" || type === "apiKey",
  claudeAgent: (type) => type !== undefined && !CLAUDE_INDIRECT_AUTH.has(type),
};

// A custom endpoint serves whatever names its owner chose, and so can one that could not be read.
// A list that is not from a complete, ready probe can still hold such names: the registry keeps
// earlier models when a probe fails.
export const listsVendorModels = ({ driver, auth, status, modelsIncomplete }: ServerProvider) =>
  status === "ready" &&
  modelsIncomplete !== true &&
  auth.endpoint === undefined &&
  auth.endpointUnknown !== true &&
  auth.type !== "customEndpoint" &&
  (VENDOR_CATALOG_DRIVERS.has(driver) ||
    (Object.hasOwn(SIGNS_IN_TO_VENDOR, driver) && SIGNS_IN_TO_VENDOR[driver]!(auth.type)));

/** The ids a catalog can list a reported model under: without its vendor, date or effort. */
export function modelIdCandidates(model: string): ReadonlyArray<string> {
  const leaf = model.slice(model.lastIndexOf("/") + 1);
  return [model, leaf, leaf.replace(DATED_SNAPSHOT, ""), leaf.replace(EFFORT_SUFFIX, "")];
}
