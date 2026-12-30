import { S2CODE_COMMIT_TRAILER, S2CODE_MARKDOWN_CREDIT } from "@t3tools/shared/productIdentity";

const AGENT_EMAILS = new Set([
  "noreply@anthropic.com",
  "claude@anthropic.com",
  "noreply@openai.com",
  "codex@openai.com",
  "cursoragent@cursor.com",
  "copilot@github.com",
  "noreply@github.com",
]);

// GitHub writes Copilot's trailer with its bot account's numbered noreply address.
const COPILOT_BOT_EMAIL = /^\d+\+copilot@users\.noreply\.github\.com$/;

const GENERATED_BY_AGENT =
  /^(?:🤖\s*)?generated (?:with|by)\s+(?:claude(?: code)?|codex|cursor|github copilot|copilot|opencode|grok|antigravity)[.!]?$/i;

const CO_AUTHOR_PREFIX = /^co-authored-by:/i;
const PRODUCT_CREDITS = new Set([
  S2CODE_COMMIT_TRAILER.toLowerCase(),
  S2CODE_MARKDOWN_CREDIT.toLowerCase(),
]);

function isAgentAuthor(text: string): boolean {
  const prefix = CO_AUTHOR_PREFIX.exec(text);
  if (prefix === null || !text.endsWith(">")) return false;
  const emailStart = text.lastIndexOf("<");
  if (emailStart < prefix[0].length) return false;
  const email = text.slice(emailStart + 1, -1).toLowerCase();
  if (COPILOT_BOT_EMAIL.test(email)) return true;
  if (!AGENT_EMAILS.has(email)) return false;
  // GitHub's generic noreply address is also used by people; require Copilot's name.
  return (
    email !== "noreply@github.com" ||
    /^(?:github )?copilot$/i.test(text.slice(prefix[0].length, emailStart).trim())
  );
}

export type ProductAttributionFormat = "commit-body" | "commit-message" | "markdown";
export type MergeMessageFormat = Exclude<ProductAttributionFormat, "markdown">;

export function removeAgentCredits(message: string): string {
  return rewriteCredits(message);
}

export function withProductAttribution(message: string, format: ProductAttributionFormat): string {
  return rewriteCredits(message, format);
}

const AGENT_NAME =
  /^(?:(?:openai|anthropic|google|github) )?(?:claude|codex|chatgpt|gpt-?\d+(?:\.\d+)*(?:-[\w.-]+)?|gemini|antigravity|copilot|opencode|cursor|kiro|grok|muse code|pi agent|s2code)(?=$|[\s,(])/i;
const CREDIT_PREFIX =
  /^(?:🤖\s*)?(?:(?:change )?(?:created|generated|produced|written|authored|made|built|implemented) (?:by|with)|model and harness|attribution|source):?\s+/i;
const HARNESS_SUFFIX =
  /(?:, | \/ | via | in | with | \()(?:codex|claude(?: code)?|antigravity|cursor|(?:github )?copilot|opencode|kiro|grok|muse code|pi|fx)(?: cli| harness)?\)?$/i;

function isProducerCredit(footer: string): boolean {
  const signature = footer
    .replaceAll("**", "")
    .replace(/[.!]$/, "")
    .replace(/ \((?:T3 Code|s2code)\)$/i, "")
    .replace(/ \((?:low|medium|high|xhigh|max|persistent)\)$/i, "");
  if (/^model:\s*\S.*[;,|/·]\s*(?:agent|harness):\s*\S/i.test(signature)) return true;
  if (/^model:\s+/i.test(signature)) return HARNESS_SUFFIX.test(signature);
  const prefix = CREDIT_PREFIX.exec(signature);
  if (!prefix) return false;
  const identity = signature.slice(prefix[0].length);
  // A named harness can identify a private model slug, too.
  if (
    HARNESS_SUFFIX.test(identity) &&
    (AGENT_NAME.test(identity) || /^change produced by:/i.test(signature))
  )
    return true;
  if (!AGENT_NAME.test(identity)) return false;
  // Some model families follow the version with a single named variant.
  if (
    /(?:generated|created|written) with /i.test(prefix[0]) &&
    /^(?:Gemini|GPT-?\d+(?:\.\d+)*) [A-Z][a-z]+$/.test(identity)
  )
    return true;
  return identity
    .split(/\s+/)
    .slice(1)
    .every(
      (word) =>
        /^(?:[\d.][\w.-]*|code|cli|opus|sonnet|haiku|pro|flash|mini|nano|harness|agent)$/i.test(
          word,
        ) || AGENT_NAME.test(word),
    );
}

const CHERRY_PICK_TRAILER = /^\(cherry picked from commit [0-9a-f]{7,64}\)$/i;

const isTrailerLine = (line: string): boolean =>
  /^[\w-]+:[ \t]+\S/.test(line) || CHERRY_PICK_TRAILER.test(line.replace(/\r?\n$/, ""));

const isCommitFormat = (format: string | undefined): format is MergeMessageFormat =>
  format === "commit-body" || format === "commit-message";

function endsWithTrailers(lines: readonly string[], format: MergeMessageFormat): boolean {
  const start = lines.findLastIndex((line) => line.trim() === "") + 1;
  // A complete commit message starts with its subject, which is never a trailer.
  const first = format === "commit-message" ? Math.max(start, 1) : start;
  const block = lines.slice(first);
  return (
    block.length > 0 &&
    block.every((line, index) => isTrailerLine(line) || (index > 0 && /^[ \t]/.test(line)))
  );
}

function rewriteCredits(message: string, format?: ProductAttributionFormat): string {
  let fence: string | undefined;
  let removed = false;
  let pairedHarnessLine = -1;
  let inDetailList = false;
  const possibleFooters = new Set<number>();
  const source = message.split(/(?<=\n)/);
  for (const [index, rawLine] of source.entries()) {
    const line = rawLine.replace(/\r?\n$/, "");
    if (/^(?: {4}|\t)/.test(line)) continue;
    const delimiter = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    const marker = delimiter?.[1];
    const remainder = delimiter?.[2] ?? "";
    if (marker !== undefined) {
      if (fence === undefined) {
        if (marker[0] === "~" || !remainder.includes("`")) fence = marker;
      } else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        /^[ \t]*$/.test(remainder)
      ) {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) continue;
    const trimmed = line.trim();
    const plain = trimmed.replace(/^(?:[-*]\s+)/, "");
    const listItem = plain !== trimmed;
    if (!listItem) inDetailList = false;
    const text = format ? plain.replace(/^(\*{1,2}|_{1,2})(.+)\1$/, "$2") : plain;
    const footer = text.replace(
      /\[([^[\]\r\n]+)\]\(https:\/\/(?:claude\.ai|claude\.com|www\.anthropic\.com|chatgpt\.com|openai\.com|cursor\.com|github\.com|opencode\.ai|x\.ai|antigravity\.google)(?:\/[^\s)[\]]*)?\)/gi,
      "$1",
    );
    if (
      isAgentAuthor(text) ||
      GENERATED_BY_AGENT.test(footer) ||
      (format && PRODUCT_CREDITS.has(text.toLowerCase()))
    ) {
      source[index] = "";
      removed = true;
      continue;
    }
    if (!format) continue;
    // A model label alone often describes the bug being reported.
    const label = text.replaceAll("**", "");
    if (inDetailList && /^(?:model|harness|agent|source):/i.test(label)) continue;
    const pairedModel =
      /^model:\s*\S/i.test(label) &&
      /^ {0,3}(?:[-*] )?(?:harness|agent):\s*\S/i.test(
        source[index + 1]?.replaceAll("**", "") ?? "",
      );
    if (pairedModel) pairedHarnessLine = index + 1;
    if (pairedModel || index === pairedHarnessLine || isProducerCredit(footer)) {
      possibleFooters.add(index);
    } else if (listItem) {
      inDetailList = true;
    }
  }
  if (!removed && !format) return message;
  // Model and source fields can be diagnostic details in a report or its squash message.
  // Only treat them as signatures at the end, allowing other Git trailers to follow.
  for (let i = source.length - 1; i >= 0 && possibleFooters.size > 0; i--) {
    const line = source[i]!;
    if (possibleFooters.has(i)) source[i] = "";
    else if (/^(?:-{3,}|\*{3,}|_{3,})?$/.test(line.trim())) continue;
    else if (!isCommitFormat(format) || !isTrailerLine(line)) break;
  }
  const lines = source.filter(Boolean);
  while (lines.length > 1 && /^[ \t]*\r?\n?$/.test(lines.at(-1)!)) {
    lines.pop();
  }
  const body = lines.join("").replace(/\r?\n$/, "");
  if (!format) return body;
  const credit = isCommitFormat(format) ? S2CODE_COMMIT_TRAILER : S2CODE_MARKDOWN_CREDIT;
  if (!body.trim()) return credit;
  const newline = message.includes("\r\n") ? "\r\n" : "\n";
  // Git recognizes human sign-offs and co-authors only in the final trailer block.
  const joinsTrailers = isCommitFormat(format) && !fence && endsWithTrailers(lines, format);
  return (
    body + (fence ? newline + fence : "") + (joinsTrailers ? newline : newline + newline) + credit
  );
}
