import type { AgentMcpServerWithheldValue } from "@t3tools/contracts";

export type AgentMcpReferenceStyle = "claude" | "cursor" | "literal" | "opencode" | "t3";

interface RedactedText {
  readonly value: string;
  readonly withheld: boolean;
}

const REDACTED = "redacted";
const SIMPLE_REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;
const DOLLAR_REFERENCE = /\$\{(env:)?[A-Za-z_][A-Za-z0-9_]*(?::-([^}]*))?\}/g;
const OPENCODE_ENV = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const OPENCODE_FILE = /\{file:[^}]*\}/;
const SECRET_KEY =
  /(?:^|[-_.])(auth(?:orization)?|token|api[-_.]?key|key|secret|password|passwd|credential|private[-_.]?key|client[-_.]?secret|access[-_.]?key|license[-_.]?key)(?:$|[-_.])/i;
const HEADER_FLAG = /^(?:-H|--header|--http-header)$/i;
const TOKEN_SHAPE = new RegExp(
  [
    "(?:Bearer|Basic|Token)\\s+\\S+",
    "sk-[A-Za-z0-9_-]{12,}",
    "github_pat_[A-Za-z0-9_]{12,}",
    "gh[pousr]_[A-Za-z0-9_]{20,}",
    "xox[baprs]-[A-Za-z0-9-]{12,}",
    "AKIA[0-9A-Z]{16}",
    "[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}",
    "[A-Za-z0-9_-]{32,}",
  ].join("|"),
  "i",
);

function references(text: string, style: AgentMcpReferenceStyle): RedactedText {
  if (style === "opencode") {
    if (OPENCODE_FILE.test(text) || DOLLAR_REFERENCE.test(text)) {
      DOLLAR_REFERENCE.lastIndex = 0;
      return { value: REDACTED, withheld: true };
    }
    DOLLAR_REFERENCE.lastIndex = 0;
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
        (style === "claude" && envPrefix !== undefined)
      ) {
        unsupported = true;
      }
      return match;
    },
  );
  DOLLAR_REFERENCE.lastIndex = 0;
  return unsupported ? { value: REDACTED, withheld: true } : { value, withheld: false };
}

const plainReference = (value: string) => SIMPLE_REFERENCE.test(value);
const tokenShaped = (value: string) => TOKEN_SHAPE.test(value);

function redactUrl(text: string, style: AgentMcpReferenceStyle): RedactedText {
  const normalized = references(text, style);
  if (normalized.withheld) {
    return { value: "https://redacted.invalid/", withheld: true };
  }
  const url = normalized.value;
  const scheme = /^(https?:\/\/)/i.exec(url);
  if (scheme === null) {
    return tokenShaped(url) ? { value: REDACTED, withheld: true } : normalized;
  }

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
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        // An invalid escape stays byte-for-byte unless it otherwise matches a token shape.
      }
      if (!tokenShaped(decoded)) return segment;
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
            if (equals === -1 || equals === part.length - 1) return part;
            const rawValue = part.slice(equals + 1);
            let decoded = rawValue;
            try {
              decoded = decodeURIComponent(rawValue);
            } catch {
              // Treat undecodable values as literals and withhold them.
            }
            if (plainReference(decoded)) return part;
            changed = true;
            return `${part.slice(0, equals + 1)}${REDACTED}`;
          })
          .join("&");
  const safeFragment =
    fragment === undefined || fragment.length === 0 || plainReference(fragment)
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
  if (header) {
    const value = redactHeader(normalized.value);
    return { value, withheld: value !== normalized.value };
  }
  if (forceSecret && !plainReference(normalized.value)) {
    return { value: REDACTED, withheld: true };
  }

  const asUrl = redactUrl(normalized.value, "t3");
  if (asUrl.withheld || asUrl.value !== normalized.value) return asUrl;

  const equals = /^([^=]+)=(.*)$/.exec(normalized.value);
  if (equals !== null && SECRET_KEY.test(equals[1]!)) {
    if (plainReference(equals[2]!)) return normalized;
    return { value: `${equals[1]}=${REDACTED}`, withheld: true };
  }
  if (tokenShaped(normalized.value)) return { value: REDACTED, withheld: true };
  return normalized;
}

export function redactCommand(
  command: string,
  style: AgentMcpReferenceStyle,
): { readonly command: string; readonly withheld: ReadonlyArray<AgentMcpServerWithheldValue> } {
  const normalized = references(command, style);
  if (!normalized.withheld && !tokenShaped(normalized.value)) {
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
    if (!normalized.withheld && HEADER_FLAG.test(normalized.value)) {
      headerNext = true;
      secretNext = false;
      return normalized.value;
    }
    if (!normalized.withheld && /^--?[^=]+$/.test(normalized.value)) {
      const key = normalized.value.replace(/^--?/, "");
      if (SECRET_KEY.test(key)) {
        secretNext = true;
        headerNext = false;
        return normalized.value;
      }
    }

    const equalFlag = !normalized.withheld ? /^(--?[^=]+)=(.*)$/.exec(normalized.value) : null;
    let result: RedactedText;
    if (equalFlag !== null && HEADER_FLAG.test(equalFlag[1]!)) {
      const value = redactHeader(equalFlag[2]!);
      result = {
        value: `${equalFlag[1]}=${value}`,
        withheld: value !== equalFlag[2],
      };
    } else if (equalFlag !== null && SECRET_KEY.test(equalFlag[1]!.replace(/^--?/, ""))) {
      result = plainReference(equalFlag[2]!)
        ? normalized
        : { value: `${equalFlag[1]}=${REDACTED}`, withheld: true };
    } else {
      result = redactArgumentValue(arg, style, secretNext, headerNext);
    }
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
  const result = redactUrl(url, style);
  return {
    url: result.value,
    withheld: result.withheld ? [{ kind: "url" }] : [],
  };
}

export function redactUrlForComparison(url: string): string {
  return redactUrl(url, "t3").value;
}
