import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts/environment";
import { ATTACHMENT_UPLOAD_OFFSET_HEADER } from "@t3tools/contracts/assets";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  // Disk-image previews probe with a suffix range (`bytes=-512`), which is not CORS-safelisted.
  "range",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = [
  "etag",
  "content-range",
  "content-encoding",
  ATTACHMENT_UPLOAD_OFFSET_HEADER,
] as const;

/** Origins of the Electron renderer, packaged and dev. */
export const DESKTOP_RENDERER_ORIGINS = [
  "t3code://app",
  "t3code-dev://app",
  "s2code://app",
  "s2code-dev://app",
  "s2code-nightly://app",
  "s2code-preview://app",
  "shuv2code://app",
  "shuv2code-dev://app",
  "shuv2code-nightly://app",
  "shuv2code-preview://app",
] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
