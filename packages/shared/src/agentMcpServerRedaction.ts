import type { AgentMcpServerWithheldValue } from "@t3tools/contracts/agentTools";

export type AgentMcpReferenceStyle = "claude" | "cursor" | "literal" | "opencode" | "t3";

interface RedactedText {
  readonly value: string;
  readonly withheld: boolean;
}

const REDACTED = "redacted";
const REDACTED_SERVER_URL = "https://redacted.invalid/";
const SIMPLE_REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;
const DOLLAR_REFERENCE = /\$\{(env:)?[A-Za-z_][A-Za-z0-9_]*(?::-([^}]*))?\}/g;
const DOLLAR_REFERENCE_TEST = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/;
const OPENCODE_ENV = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const OPENCODE_FILE = /\{file:[^}]*\}/;
const URI_SCHEME = /^([a-z][a-z0-9+.-]*:\/\/)/i;
const CANONICAL_HTTP_URL = /^https?:\/\/[^/]/i;
const SECRET_KEY =
  /(?:^|[-_.])(auth(?:orization)?|token|api[-_.]?key|key|secret|password|passwd|credential|private[-_.]?key|client[-_.]?secret|access[-_.]?key|license[-_.]?key)(?:$|[-_.])/i;
const HEADER_FLAG = /^(?:-H|--header|--http-header)$/;
const AUTH_TOKEN = /^(?:Bearer|Basic|Token)\s+\S+$/i;
const KNOWN_TOKEN =
  /(?:^|[^A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})(?:$|[^A-Za-z0-9_-])/;
const JWT =
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}(?:$|[^A-Za-z0-9_-])/;
const LOWERCASE_IDENTIFIER = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/;
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{32,}$/;

function references(text: string, style: AgentMcpReferenceStyle): RedactedText {
  if (style === "opencode") {
    if (OPENCODE_FILE.test(text) || DOLLAR_REFERENCE_TEST.test(text)) {
      return { value: REDACTED, withheld: true };
    }
    return {
      value: text.replace(OPENCODE_ENV, (_match, name: string) => `\${${name}}`),
      withheld: false,
    };
  }

  let unsupported = false;
  const value = text.replace(
    DOLLAR_REFERENCE,
    (match, envPrefix: string | undefined, fallback: string | undefined) => {
      if (
        style === "literal" ||
        fallback !== undefined ||
        (style === "claude" && envPrefix !== undefined) ||
        (style === "cursor" && envPrefix === undefined)
      ) {
        unsupported = true;
      }
      return match;
    },
  );
  return unsupported ? { value: REDACTED, withheld: true } : { value, withheld: false };
}

const plainReference = (value: string) => SIMPLE_REFERENCE.test(value);

function secretKey(value: string): boolean {
  return SECRET_KEY.test(
    value.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/([a-z0-9])([A-Z])/g, "$1-$2"),
  );
}

function tokenShaped(value: string): boolean {
  if (plainReference(value)) return false;
  if (AUTH_TOKEN.test(value)) return true;
  if (value.startsWith("-") || value.startsWith("/") || value.startsWith("@")) {
    return false;
  }
  if (KNOWN_TOKEN.test(value) || JWT.test(value)) return true;
  if (LOWERCASE_IDENTIFIER.test(value) || !OPAQUE_TOKEN.test(value)) return false;
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function whatwgNormalizesHttpUrl(value: string): boolean {
  if (CANONICAL_HTTP_URL.test(value) && !/[\t\r\n\\]/.test(value)) return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function redactUrl(
  text: string,
  style: AgentMcpReferenceStyle,
  collapseReferences = false,
): RedactedText {
  const normalized = references(text.trim(), style);
  if (normalized.withheld || whatwgNormalizesHttpUrl(normalized.value)) {
    return { value: REDACTED, withheld: true };
  }
  const scheme = URI_SCHEME.exec(normalized.value);
  if (scheme === null) {
    const original = references(text, style);
    return tokenShaped(original.value) ? { value: REDACTED, withheld: true } : original;
  }

  const url = normalized.value;
  let changed = false;
  const fragmentAt = url.indexOf("#", scheme[0].length);
  const beforeFragment = fragmentAt === -1 ? url : url.slice(0, fragmentAt);
  const fragment = fragmentAt === -1 ? undefined : url.slice(fragmentAt + 1);
  const queryAt = beforeFragment.indexOf("?", scheme[0].length);
  const beforeQuery = queryAt === -1 ? beforeFragment : beforeFragment.slice(0, queryAt);
  const query = queryAt === -1 ? undefined : beforeFragment.slice(queryAt + 1);
  const pathAt = beforeQuery.indexOf("/", scheme[0].length);
  let authority = pathAt === -1 ? beforeQuery : beforeQuery.slice(0, pathAt);
  let path = pathAt === -1 ? "" : beforeQuery.slice(pathAt);

  const userAt = authority.lastIndexOf("@");
  if (userAt !== -1) {
    authority = `${scheme[0]}${REDACTED}@${authority.slice(userAt + 1)}`;
    changed = true;
  }

  path = path
    .split("/")
    .map((segment) => {
      if (!tokenShaped(decoded(segment))) return segment;
      changed = true;
      return REDACTED;
    })
    .join("/");

  const safeQuery =
    query === undefined
      ? undefined
      : query
          .split("&")
          .map((part) => {
            const equals = part.indexOf("=");
            if (equals === -1) {
              if (part.length === 0 || (!collapseReferences && plainReference(decoded(part)))) {
                return part;
              }
              changed = true;
              return REDACTED;
            }
            if (equals === part.length - 1) return part;
            const value = decoded(part.slice(equals + 1));
            if (!collapseReferences && plainReference(value)) return part;
            changed = true;
            return `${part.slice(0, equals + 1)}${REDACTED}`;
          })
          .join("&");
  const safeFragment =
    fragment === undefined ||
    fragment.length === 0 ||
    (!collapseReferences && plainReference(fragment))
      ? fragment
      : ((changed = true), REDACTED);
  const value = `${authority}${path}${safeQuery === undefined ? "" : `?${safeQuery}`}${safeFragment === undefined ? "" : `#${safeFragment}`}`;
  return { value, withheld: changed };
}

function redactHeader(text: string): string {
  const colon = text.indexOf(":");
  if (colon === -1) return REDACTED;
  const value = text.slice(colon + 1).trim();
  return plainReference(value) ? text : `${text.slice(0, colon + 1)} ${REDACTED}`;
}

function redactArgumentValue(
  text: string,
  style: AgentMcpReferenceStyle,
  forceSecret: boolean,
  header: boolean,
): RedactedText {
  const normalized = references(text, style);
  if (normalized.withheld) return { value: REDACTED, withheld: true };
  if (plainReference(normalized.value)) return normalized;
  if (header) {
    const value = redactHeader(normalized.value);
    return { value, withheld: value !== normalized.value };
  }
  if (forceSecret) return { value: REDACTED, withheld: true };

  const asUrl = redactUrl(normalized.value, "t3");
  if (asUrl.withheld || asUrl.value !== normalized.value) return asUrl;

  const equals = /^(--?[A-Za-z0-9_.-]+|[A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/.exec(normalized.value);
  if (equals !== null) {
    const key = equals[1]!;
    const value = equals[2]!;
    if (HEADER_FLAG.test(key)) {
      const safe = redactHeader(value);
      return { value: `${key}=${safe}`, withheld: safe !== value };
    }
    const bareKey = key.replace(/^--?/, "");
    if (!/^(?:no|disable)-/i.test(bareKey) && secretKey(bareKey)) {
      return plainReference(value) ? normalized : { value: `${key}=${REDACTED}`, withheld: true };
    }
    const safe = redactUrl(value, "t3");
    if (safe.withheld) return { value: `${key}=${safe.value}`, withheld: true };
  }

  return tokenShaped(normalized.value) ? { value: REDACTED, withheld: true } : normalized;
}

export function redactCommand(
  command: string,
  style: AgentMcpReferenceStyle,
): { readonly command: string; readonly withheld: ReadonlyArray<AgentMcpServerWithheldValue> } {
  const normalized = references(command, style);
  if (
    !normalized.withheld &&
    (plainReference(normalized.value) || !tokenShaped(normalized.value))
  ) {
    return { command: normalized.value, withheld: [] };
  }
  return { command: REDACTED, withheld: [{ kind: "command" }] };
}

export function redactArguments(
  args: ReadonlyArray<string>,
  style: AgentMcpReferenceStyle,
): {
  readonly args: ReadonlyArray<string>;
  readonly withheld: ReadonlyArray<AgentMcpServerWithheldValue>;
} {
  let secretNext = false;
  let headerNext = false;
  const withheld: Array<AgentMcpServerWithheldValue> = [];
  const safe = args.map((arg, index) => {
    const normalized = references(arg, style);
    const anotherFlag = !normalized.withheld && /^--?[^=]+(?:=.*)?$/.test(normalized.value);
    if (anotherFlag) {
      secretNext = false;
      headerNext = false;
    }
    if (!normalized.withheld && HEADER_FLAG.test(normalized.value)) {
      headerNext = true;
      return normalized.value;
    }
    const attachedHeader = !normalized.withheld ? /^-H(.+)$/.exec(normalized.value) : null;
    if (attachedHeader !== null) {
      if (!attachedHeader[1]!.includes(":")) {
        withheld.push({ kind: "argument", index });
        return REDACTED;
      }
      const value = redactHeader(attachedHeader[1]!);
      if (value !== attachedHeader[1]) withheld.push({ kind: "argument", index });
      return `-H${value}`;
    }
    if (!normalized.withheld && /^--?[^=]+$/.test(normalized.value)) {
      const key = normalized.value.replace(/^--?/, "");
      if (!/^(?:no|disable)-/i.test(key) && secretKey(key)) {
        secretNext = true;
        return normalized.value;
      }
    }

    const result = redactArgumentValue(arg, style, secretNext, headerNext);
    secretNext = false;
    headerNext = false;
    if (result.withheld) withheld.push({ kind: "argument", index });
    return result.value;
  });
  return { args: safe, withheld };
}

export function redactServerUrl(
  url: string,
  style: AgentMcpReferenceStyle,
): { readonly url: string; readonly withheld: ReadonlyArray<AgentMcpServerWithheldValue> } {
  const result = redactUrl(url.trim(), style);
  return {
    url: result.withheld && result.value === REDACTED ? REDACTED_SERVER_URL : result.value,
    withheld: result.withheld ? [{ kind: "url" }] : [],
  };
}

export function redactUrlForComparison(url: string): string {
  return redactUrl(url.trim(), "t3", true).value;
}
