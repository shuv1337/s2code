import { parseActiveThreadPath } from "../keyboard/hardwareKeyboardCommands";
import { EnvironmentId, ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import { IosPushAlertData } from "@t3tools/contracts/iosPush";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface AgentNotificationThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface AgentNotificationTarget extends AgentNotificationThread {
  readonly transport: "direct" | "relay";
  readonly notificationId?: string;
  readonly runId?: RunId;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function notificationRequest(response: unknown) {
  return record(record(record(response)?.notification)?.request);
}

function threadTarget(environmentId: unknown, threadId: unknown): AgentNotificationThread | null {
  if (typeof environmentId !== "string" || typeof threadId !== "string") return null;
  if (!environmentId.trim() || !threadId.trim()) return null;
  try {
    // Relay targets also feed the existing Android URL-based suppression.
    encodeURIComponent(environmentId);
    encodeURIComponent(threadId);
    return { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) };
  } catch {
    return null;
  }
}

function threadFromDeepLink(value: string): AgentNotificationThread | null {
  const parts = /^\/threads\/([^/?#]+)\/([^/?#]+)$/.exec(value);
  if (!parts || value.trim() !== value) return null;
  try {
    return threadTarget(decodeURIComponent(parts[1]!), decodeURIComponent(parts[2]!));
  } catch {
    return null;
  }
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

/** Encoded like the links in alerts; navigation paths leave characters such as `:` plain. */
export function threadDeepLinkOnScreen(pathname: string): string | null {
  const thread = parseActiveThreadPath(pathname);
  return thread && encodeThreadDeepLink(thread);
}

export function sameNotificationThread(a: AgentNotificationThread, b: AgentNotificationThread) {
  return a.environmentId === b.environmentId && a.threadId === b.threadId;
}

const decodeDirectAlert = Schema.decodeUnknownOption(IosPushAlertData);

export function extractAgentNotificationTarget(response: unknown): AgentNotificationTarget | null {
  const data = record(record(notificationRequest(response)?.content)?.data);
  if (!data) return null;
  if ("v" in data) {
    // A malformed or unknown version must never be reinterpreted as relay data.
    const direct = Option.getOrNull(decodeDirectAlert(data));
    return direct && { ...direct, transport: "direct" };
  }

  const explicit = typeof data.deepLink === "string" ? threadFromDeepLink(data.deepLink) : null;
  const thread = explicit ?? threadTarget(data.environmentId, data.threadId);
  return thread && { ...thread, transport: "relay" };
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (target: AgentNotificationTarget) => void;
}): void {
  const target = extractAgentNotificationTarget(input.response);
  const nativeId = notificationRequest(input.response)?.identifier;
  const id = target?.notificationId
    ? `direct:${target.notificationId}`
    : typeof nativeId === "string"
      ? `native:${nativeId}`
      : null;
  if (id && input.handledResponseIds.has(id)) return;
  if (target)
    input.navigate({ ...target, ...(target.notificationId || !id ? {} : { notificationId: id }) });
  if (id) input.handledResponseIds.add(id);
}
