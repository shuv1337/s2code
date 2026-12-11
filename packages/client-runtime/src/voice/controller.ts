import {
  VOICE_PRE_SESSION_ID,
  type EnvironmentId,
  type VoiceReportEvent,
  type VoiceReportInput,
  type VoiceStartInput,
  type VoiceStartResult,
  type VoiceToolInput,
  type VoiceToolResult,
} from "@t3tools/contracts";
import { parseSpokenAnswer } from "@t3tools/shared/voice/confirmation";
import { isLongRunningVoiceTool, isSideEffectVoiceTool } from "@t3tools/shared/voice/allowlist";
import { redactVoiceLogText } from "@t3tools/shared/voice/logRedaction";
import { toolPayload } from "@t3tools/shared/voice/resultSummary";

export interface VoiceTransport {
  connect(input: {
    exchangeOffer: (sdp: string) => Promise<string>;
    onData: (data: string) => void;
    onConnectionStateChange: (state: string) => void;
    onMicrophoneEnded: () => void;
    playRemoteAudio: boolean;
  }): Promise<void>;
  send(event: Record<string, unknown>): void;
  setMuted(muted: boolean): void;
  close(): void;
}
export interface VoiceTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly environmentLabel?: string;
  readonly threadId?: string;
  readonly projectId?: string;
}
export interface VoiceState {
  readonly phase: "idle" | "connecting" | "live" | "finishing" | "ended" | "error";
  readonly mode: "call" | "dictation";
  readonly target: VoiceTarget | null;
  readonly muted: boolean;
  readonly userText: string;
  readonly assistantText: string;
  readonly error: string | null;
  readonly tools: readonly {
    callId: string;
    name: string;
    status: "running" | "completed" | "failed" | "confirmation_required";
    output: string;
  }[];
  readonly confirmation: { callId: string; prompt: string } | null;
  /** Recent non-streaming provider events, oldest first, for diagnosing a stuck call. */
  readonly events: readonly { id: number; seconds: number; type: string; detail?: string }[];
}
export interface VoiceDependencies {
  readonly transport: () => VoiceTransport;
  readonly start: (
    environmentId: EnvironmentId,
    input: VoiceStartInput,
  ) => Promise<VoiceStartResult>;
  readonly end: (environmentId: EnvironmentId, sessionId: string) => Promise<void>;
  readonly execute: (
    environmentId: EnvironmentId,
    input: VoiceToolInput,
  ) => Promise<VoiceToolResult>;
  readonly confirm: (
    environmentId: EnvironmentId,
    input: { sessionId: string; callId: string; accepted: boolean },
  ) => Promise<VoiceToolResult>;
  readonly report: (environmentId: EnvironmentId, input: VoiceReportInput) => Promise<void>;
}
const initial: VoiceState = {
  phase: "idle",
  mode: "call",
  target: null,
  muted: false,
  userText: "",
  assistantText: "",
  error: null,
  tools: [],
  confirmation: null,
  events: [],
};
const EVENT_LOG_SIZE = 30;
const LOOKUP_STALL_MS = 15_000;
const REPORT_FLUSH_MS = 2_000;
const reportMs = (value: number) => Math.min(86_400_000, Math.max(0, Math.round(value)));
const LOOKUP_FAILURES = new Set(["response.failed", "response.incomplete", "error"]);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function lookupFailureMessage(event: Record<string, unknown>): string | undefined {
  const response = object(event.response);
  const error = object(event.error) ?? object(response?.error);
  const message = error?.message ?? object(response?.incomplete_details)?.reason ?? event.message;
  return typeof message === "string" && message.trim() ? message.trim().slice(0, 300) : undefined;
}

export class VoiceController {
  #state: VoiceState = initial;
  #listeners = new Set<() => void>();
  #transport: VoiceTransport | null = null;
  #sessionId: string | null = null;
  #epoch = 0;
  #seen = new Set<string>();
  #confirmText = "";
  #dictationDone: (() => void) | null = null;
  #startupTimer: ReturnType<typeof setTimeout> | undefined;
  #confirmationTimer: ReturnType<typeof setTimeout> | undefined;
  #startedAt = 0;
  #eventCount = 0;
  // Delegated backend work; a lookup the provider drops otherwise leaves the call silent.
  #lookups = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | undefined; calledTool: boolean }
  >();
  #callLookups = new Map<string, string>();
  #reportSessionId: string | null = null;
  #reportTarget: VoiceTarget | null = null;
  #reportMode: "call" | "dictation" = "call";
  #pending: VoiceReportEvent[] = [];
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #reportedConnect = false;
  #reportedDisconnect = false;
  #connectAttempt = 1;
  #sawDrop = false;
  #dropAt = 0;
  #turnCount = 0;
  #turns: {
    user?: { id: string; startedAt: number; text: string; audioAt?: number };
    assistant?: { id: string; startedAt: number; text: string; audioAt?: number };
  } = {};
  readonly dependencies: VoiceDependencies;
  constructor(dependencies: VoiceDependencies) {
    this.dependencies = dependencies;
  }
  readonly getSnapshot = () => this.#state;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  #update(patch: Partial<VoiceState>) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }
  selectTarget(target: VoiceTarget) {
    if (!["connecting", "live", "finishing"].includes(this.#state.phase))
      this.#update({ target, mode: "call" });
  }
  async start(target: VoiceTarget, mode: "call" | "dictation" = "call") {
    if (["connecting", "live", "finishing"].includes(this.#state.phase)) return;
    const epoch = ++this.#epoch;
    const transport = this.dependencies.transport();
    this.#transport = transport;
    this.#seen.clear();
    this.#confirmText = "";
    this.#clearLookups();
    this.#resetReport(target, mode);
    // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
    this.#startedAt = Date.now();
    this.#update({ ...initial, phase: "connecting", target, mode });
    // oxlint-disable-next-line effecttsgo/global-timers -- this imperative media controller also runs outside an Effect runtime
    this.#startupTimer = setTimeout(() => {
      if (epoch === this.#epoch)
        void this.#fail("Voice did not become ready. Check your connection and retry.");
    }, 45_000);
    try {
      await transport.connect({
        exchangeOffer: async (sdp) => {
          const result = await this.dependencies.start(target.environmentId, { sdp, mode });
          if (epoch !== this.#epoch) {
            await this.dependencies.end(target.environmentId, result.sessionId);
            return result.sdp;
          }
          this.#sessionId = result.sessionId;
          this.#reportSessionId = result.sessionId;
          void this.#flush();
          return result.sdp;
        },
        onData: (data) => {
          if (epoch === this.#epoch) this.#receive(data);
        },
        onConnectionStateChange: (state) => {
          if (epoch !== this.#epoch) return;
          if (state === "connected") {
            this.#noteReconnect();
            return;
          }
          if (state === "failed" || state === "disconnected" || state === "closed") {
            this.#sawDrop = true;
            // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
            this.#dropAt = Date.now();
            void this.#fail("Voice connection lost. Start a new call to reconnect.");
          }
        },
        onMicrophoneEnded: () => {
          if (epoch === this.#epoch)
            void this.#fail("The microphone disconnected. Reconnect it and try again.");
        },
        playRemoteAudio: mode === "call",
      });
    } catch (error) {
      if (epoch === this.#epoch)
        await this.#fail(
          error instanceof Error ? error.message : "Could not start voice. Try again.",
        );
    }
  }
  async #fail(message: string) {
    this.#enqueue({
      type: "error",
      where: "client",
      reason: "failed",
      message: redactVoiceLogText(message, 200),
    });
    const closing = this.end();
    this.#update({ phase: "error", error: message });
    await closing;
  }
  setMuted(muted: boolean) {
    this.#transport?.setMuted(muted);
    if (this.#state.mode === "call")
      this.#transport?.send({
        type: muted ? "session.input_audio.mute" : "session.input_audio.unmute",
      });
    this.#update({ muted });
  }
  async end() {
    ++this.#epoch;
    clearTimeout(this.#startupTimer);
    clearTimeout(this.#confirmationTimer);
    this.#clearLookups();
    this.#dictationDone?.();
    this.#dictationDone = null;
    const transport = this.#transport;
    const sessionId = this.#sessionId;
    const target = this.#state.target;
    this.#transport = null;
    this.#sessionId = null;
    transport?.setMuted(true);
    if (this.#state.mode === "call") transport?.send({ type: "session.close" });
    transport?.close();
    this.#finishTurns();
    this.#reportDisconnect();
    const flushing = this.#flush(this.#reportSessionId === null);
    this.#update({ phase: "ended", muted: false, confirmation: null });
    await flushing;
    if (sessionId && target)
      await this.dependencies.end(target.environmentId, sessionId).catch(() => undefined);
  }
  async finishDictation(): Promise<string | null> {
    if (this.#state.mode !== "dictation" || this.#state.phase !== "live") return null;
    const epoch = this.#epoch;
    this.#update({ phase: "finishing" });
    this.#transport?.setMuted(true);
    const finalized = await new Promise<boolean>((resolve) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- bounds the native/browser data-channel final transcript wait
      const timer = setTimeout(() => resolve(false), 5000);
      this.#dictationDone = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.#transport?.send({ type: "input_audio_buffer.commit" });
    });
    if (epoch !== this.#epoch) return null;
    if (!finalized) {
      await this.#fail(
        "Transcription did not finish. Your draft is unchanged; copy any captured words below.",
      );
      return null;
    }
    const text = this.#state.userText;
    await this.end();
    return text;
  }
  #receive(data: string) {
    let event: Record<string, unknown> | undefined;
    try {
      event = object(JSON.parse(data));
    } catch {
      return;
    }
    if (!event) return;
    this.#log(event);
    this.#trackLookup(event);
    if (
      event.type === "session.started" ||
      (this.#state.mode === "dictation" && event.type === "session.created")
    ) {
      clearTimeout(this.#startupTimer);
      this.#update({ phase: "live" });
      const target = this.#state.target;
      if (target && this.#state.mode === "call")
        this.#transport?.send({
          type: "session.thinking.append",
          delegation_id: null,
          content: `Selected environment: ${target.environmentLabel ?? target.label}. Current project: ${target.projectId ?? "none"}. Current thread: ${target.threadId ?? "none"}.`,
        });
    }
    if (event.type === "session.closed") {
      void this.end();
      return;
    }
    if (event.type === "error" || event.type === "client.playback-error") {
      void this.#fail(
        event.type === "client.playback-error"
          ? "Speaker playback was blocked. Allow audio playback and start again."
          : "The voice provider reported an error. Start a new session.",
      );
      return;
    }
    if (event.type === "session.input_transcript.delta" && typeof event.delta === "string") {
      this.#update({ userText: (this.#state.userText + event.delta).slice(-24000) });
      if (this.#state.confirmation) {
        this.#confirmText += event.delta;
        const answer = parseSpokenAnswer(this.#confirmText);
        if (answer) void this.confirm(answer === "yes");
      }
    }
    if (event.type === "session.output_transcript.delta" && typeof event.delta === "string")
      this.#update({ assistantText: (this.#state.assistantText + event.delta).slice(-24000) });
    if (
      event.type === "conversation.item.input_audio_transcription.delta" &&
      typeof event.delta === "string"
    )
      this.#update({ userText: this.#state.userText + event.delta });
    if (
      event.type === "conversation.item.input_audio_transcription.completed" &&
      typeof event.transcript === "string"
    ) {
      this.#update({ userText: event.transcript });
      this.#dictationDone?.();
    }
    const nested = event.type === "response.event" ? object(event.event) : event;
    const item = nested?.type === "response.output_item.done" ? object(nested.item) : undefined;
    if (
      item?.type === "function_call" &&
      typeof item.call_id === "string" &&
      typeof item.name === "string"
    ) {
      let args: Record<string, unknown> | undefined;
      try {
        args =
          typeof item.arguments === "string"
            ? object(JSON.parse(item.arguments))
            : object(item.arguments);
      } catch {
        args = undefined;
      }
      if (typeof event.delegation_id === "string")
        this.#callLookups.set(item.call_id, event.delegation_id);
      void this.#tool(item.call_id, item.name, args);
    }
  }
  #resetReport(target: VoiceTarget, mode: "call" | "dictation") {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    this.#pending = [];
    this.#reportSessionId = null;
    this.#reportTarget = target;
    this.#reportMode = mode;
    this.#reportedConnect = false;
    this.#reportedDisconnect = false;
    this.#connectAttempt = 1;
    this.#sawDrop = false;
    this.#turnCount = 0;
    this.#turns = {};
  }
  #enqueue(event: VoiceReportEvent) {
    this.#pending.push(event);
    this.#armFlush();
  }
  #armFlush() {
    if (this.#flushTimer !== undefined) return;
    // oxlint-disable-next-line effecttsgo/global-timers -- batches voice diagnostics in the imperative media controller
    this.#flushTimer = setTimeout(() => {
      void this.#flush();
    }, REPORT_FLUSH_MS);
  }
  async #flush(allowPreSession = false) {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const sessionId = this.#reportSessionId ?? (allowPreSession ? VOICE_PRE_SESSION_ID : null);
    const target = this.#reportTarget;
    if (sessionId === null || target === null) {
      if (this.#pending.length > 0) this.#armFlush();
      return;
    }
    const events = this.#pending.splice(0);
    if (events.length === 0) return;
    await this.dependencies
      .report(target.environmentId, { sessionId, mode: this.#reportMode, events })
      .catch(() => undefined);
    if (this.#pending.length > 0) this.#armFlush();
  }
  #reportConnect() {
    if (this.#reportedConnect || this.#reportSessionId === null) return;
    this.#reportedConnect = true;
    this.#enqueue({
      type: "connect",
      attempt: Math.min(100, this.#connectAttempt),
      // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
      latencyMs: reportMs(Date.now() - this.#startedAt),
    });
  }
  #reportDisconnect() {
    if (this.#reportedDisconnect || this.#reportSessionId === null) return;
    this.#reportedDisconnect = true;
    this.#enqueue({
      type: "disconnect",
      attempt: Math.min(100, this.#connectAttempt),
      // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
      latencyMs: reportMs(Date.now() - this.#startedAt),
    });
  }
  #noteReconnect() {
    if (!this.#reportedConnect || !this.#sawDrop) return;
    this.#sawDrop = false;
    this.#reportedDisconnect = false;
    this.#connectAttempt += 1;
    this.#enqueue({
      type: "reconnect",
      attempt: Math.min(100, this.#connectAttempt),
      // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
      latencyMs: reportMs(Date.now() - this.#dropAt),
    });
  }
  #beginTurn(role: "user" | "assistant") {
    if (this.#turns[role]) return;
    if (role === "assistant") this.#endTurn("user");
    if (role === "user") this.#endTurn("assistant");
    const id = `${role === "user" ? "u" : "a"}${++this.#turnCount}`;
    // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
    this.#turns[role] = { id, startedAt: Date.now(), text: "" };
    this.#enqueue({ type: "turn.start", turnId: id, role });
  }
  #appendTurn(role: "user" | "assistant", text: string) {
    this.#beginTurn(role);
    const turn = this.#turns[role];
    if (!turn || turn.text.length >= 2000) return;
    turn.text = (turn.text + text).slice(0, 2000);
  }
  #endTurn(role: "user" | "assistant", finalText?: string) {
    const turn = this.#turns[role];
    if (!turn) return;
    delete this.#turns[role];
    // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
    const durationMs = reportMs(Date.now() - turn.startedAt);
    const firstAudioMs =
      role === "assistant" && turn.audioAt !== undefined
        ? reportMs(turn.audioAt - turn.startedAt)
        : undefined;
    this.#enqueue({
      type: "turn.end",
      turnId: turn.id,
      role,
      durationMs,
      ...(firstAudioMs === undefined ? {} : { firstAudioMs }),
    });
    const text = redactVoiceLogText(finalText ?? turn.text, 2000);
    if (text.trim()) this.#enqueue({ type: "transcript", role, text });
  }
  #finishTurns() {
    this.#endTurn("user");
    this.#endTurn("assistant");
  }
  #markAudio() {
    this.#beginTurn("assistant");
    const turn = this.#turns.assistant;
    // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
    if (turn && turn.audioAt === undefined) turn.audioAt = Date.now();
  }
  #auditEvent(event: Record<string, unknown>) {
    const nested = event.type === "response.event" ? object(event.event) : undefined;
    const source = nested ?? event;
    const type = String(source.type ?? event.type ?? "");
    if (type.includes("audio")) {
      this.#markAudio();
      return;
    }
    if (type === "session.started" || type === "session.created") {
      this.#reportConnect();
      return;
    }
    if (type === "error" || type === "client.playback-error") {
      this.#enqueue({
        type: "error",
        where: "provider",
        reason: "provider",
        providerType: type.slice(0, 200),
        message: redactVoiceLogText(
          lookupFailureMessage(source) ?? "The voice provider reported an error.",
          200,
        ),
      });
      return;
    }
    if (
      type === "input_audio_buffer.speech_started" ||
      type === "session.input_audio.speech_started" ||
      type === "session.input_transcript.delta" ||
      type === "conversation.item.input_audio_transcription.delta"
    ) {
      if (typeof source.delta === "string") this.#appendTurn("user", source.delta);
      else this.#beginTurn("user");
      return;
    }
    if (
      type === "input_audio_buffer.speech_stopped" ||
      type === "session.input_transcript.done" ||
      type === "conversation.item.input_audio_transcription.completed"
    ) {
      this.#endTurn("user", typeof source.transcript === "string" ? source.transcript : undefined);
      return;
    }
    if (
      type === "response.created" ||
      type === "session.output_transcript.delta" ||
      type.endsWith("transcript.delta")
    ) {
      if (typeof source.delta === "string" && type.includes("transcript"))
        this.#appendTurn("assistant", source.delta);
      else this.#beginTurn("assistant");
      return;
    }
    if (
      type === "response.done" ||
      type === "response.completed" ||
      type === "session.output_transcript.done"
    )
      this.#endTurn("assistant");
  }
  #log(event: Record<string, unknown>) {
    this.#auditEvent(event);
    const nested = event.type === "response.event" ? object(event.event) : undefined;
    const type = String(nested?.type ?? event.type ?? "unknown");
    if (/delta$|audio|usage\.updated/.test(type)) return;
    const detail = lookupFailureMessage(nested ?? event);
    const entry = {
      id: ++this.#eventCount,
      // oxlint-disable-next-line effecttsgo/global-date -- event-log offsets in the imperative media controller
      seconds: Math.round((Date.now() - this.#startedAt) / 100) / 10,
      type: nested ? `response.event/${type}` : type,
      ...(detail ? { detail } : {}),
    };
    this.#update({ events: [...this.#state.events.slice(1 - EVENT_LOG_SIZE), entry] });
  }
  #trackLookup(event: Record<string, unknown>) {
    if (this.#state.mode !== "call") return;
    if (event.type === "session.delegation.created") {
      const id = object(event.delegation)?.id;
      if (typeof id !== "string" || this.#lookups.has(id)) return;
      this.#lookups.set(id, { timer: undefined, calledTool: false });
      this.#update({
        tools: [
          ...this.#state.tools.slice(-49),
          { callId: id, name: "lookup", status: "running", output: "" },
        ],
      });
      this.#armLookup(id);
      return;
    }
    const id = event.delegation_id;
    const lookup = typeof id === "string" ? this.#lookups.get(id) : undefined;
    if (typeof id !== "string" || !lookup) return;
    const nested = event.type === "response.event" ? object(event.event) : event;
    const type = String(nested?.type ?? "");
    if (LOOKUP_FAILURES.has(type) || /^session\.delegation\..*(failed|cancelled)$/.test(type)) {
      this.#failLookup(id, lookupFailureMessage(nested ?? event) ?? "The lookup failed.");
      return;
    }
    if (type === "response.created") lookup.calledTool = false;
    if (object(nested?.item)?.type === "function_call") {
      // Our own tool run can be slow; the watchdog resumes once its output is sent.
      lookup.calledTool = true;
      clearTimeout(lookup.timer);
      return;
    }
    if (type === "response.completed" && !lookup.calledTool) {
      clearTimeout(lookup.timer);
      this.#lookups.delete(id);
      this.#toolState(id, { status: "completed" });
      return;
    }
    if (!lookup.calledTool) this.#armLookup(id);
  }
  #armLookup(id: string) {
    const lookup = this.#lookups.get(id);
    if (!lookup) return;
    clearTimeout(lookup.timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- lookup watchdog in the imperative media controller
    lookup.timer = setTimeout(
      () => this.#failLookup(id, "No response from the lookup for 15 seconds."),
      LOOKUP_STALL_MS,
    );
  }
  #failLookup(id: string, message: string) {
    const lookup = this.#lookups.get(id);
    if (!lookup) return;
    clearTimeout(lookup.timer);
    this.#lookups.delete(id);
    this.#toolState(id, { status: "failed", output: message });
    this.#transport?.send({
      type: "session.commentary.append",
      delegation_id: null,
      content: `The lookup did not finish: ${message} Tell the user it failed and offer to try again.`,
    });
  }
  #clearLookups() {
    for (const lookup of this.#lookups.values()) clearTimeout(lookup.timer);
    this.#lookups.clear();
    this.#callLookups.clear();
  }
  #toolState(callId: string, patch: Partial<VoiceState["tools"][number]>) {
    this.#update({
      tools: this.#state.tools.map((tool) =>
        tool.callId === callId ? { ...tool, ...patch } : tool,
      ),
    });
  }
  #output(callId: string, result: VoiceToolResult) {
    this.#toolState(callId, { status: result.status, output: result.output });
    if (result.status === "confirmation_required") {
      this.#confirmText = "";
      this.#update({ confirmation: { callId, prompt: result.output } });
      clearTimeout(this.#confirmationTimer);
      // oxlint-disable-next-line effecttsgo/global-timers -- spoken confirmation expires in the imperative media controller
      this.#confirmationTimer = setTimeout(() => void this.confirm(false), 20_000);
      this.#transport?.send({
        type: "session.commentary.append",
        delegation_id: null,
        content: result.output,
      });
    } else {
      this.#transport?.send({
        type: "response.item.create",
        item: { type: "function_call_output", call_id: callId, output: result.output },
      });
      this.#transport?.send({ type: "response.create" });
      const lookup = this.#callLookups.get(callId);
      if (lookup !== undefined) this.#armLookup(lookup);
    }
  }
  async #tool(callId: string, name: string, args: Record<string, unknown> | undefined) {
    if (
      this.#seen.has(callId) ||
      !this.#sessionId ||
      !this.#state.target ||
      this.#state.mode !== "call"
    )
      return;
    this.#seen.add(callId);
    const epoch = this.#epoch;
    if (args === undefined) {
      this.#update({
        tools: [...this.#state.tools.slice(-49), { callId, name, status: "failed", output: "" }],
      });
      this.#output(callId, {
        status: "completed",
        output: '{"error":"The tool arguments were not valid JSON. Retry with a JSON object."}',
      });
      this.#toolState(callId, { status: "failed" });
      return;
    }
    if (isSideEffectVoiceTool(name, args))
      this.#transport?.send({
        type: "session.commentary.append",
        delegation_id: null,
        content: `On ${typeof args.environmentId === "string" ? args.environmentId : (this.#state.target.environmentLabel ?? this.#state.target.label)}.`,
      });
    this.#update({
      tools: [...this.#state.tools.slice(-49), { callId, name, status: "running", output: "" }],
    });
    try {
      const result = await this.dependencies.execute(this.#state.target.environmentId, {
        sessionId: this.#sessionId,
        callId,
        name,
        arguments: args,
      });
      if (epoch === this.#epoch) {
        this.#output(callId, result);
        if (result.status === "completed" && isLongRunningVoiceTool(name))
          void this.#watch(callId, args, result.output, epoch);
      }
    } catch {
      if (epoch === this.#epoch) {
        this.#output(callId, {
          status: "completed",
          output: '{"error":"Action failed or permission was denied."}',
        });
        this.#toolState(callId, { status: "failed" });
      }
    }
  }
  async #watch(callId: string, args: Record<string, unknown>, output: string, epoch: number) {
    const target = this.#state.target;
    const sessionId = this.#sessionId;
    if (!target || !sessionId) return;
    try {
      const started = toolPayload(JSON.parse(output));
      const threadId = started?.threadId;
      if (typeof threadId !== "string") return;
      for (let attempt = 0; attempt < 12 && epoch === this.#epoch; attempt++) {
        const result = await this.dependencies.execute(target.environmentId, {
          sessionId,
          callId: `${callId}:wait:${attempt}`,
          name: "t3_thread_wait",
          arguments: {
            threadId,
            timeoutMs: 15_000,
            ...(typeof started?.runId === "string" ? { runId: started.runId } : {}),
            ...(typeof args.environmentId === "string"
              ? { environmentId: args.environmentId }
              : {}),
          },
        });
        if (epoch !== this.#epoch) return;
        const settled = toolPayload(JSON.parse(result.output));
        if (settled?.timedOut === false) {
          this.#transport?.send({
            type: "session.commentary.append",
            delegation_id: null,
            content: `Thread ${threadId} on ${target.environmentLabel ?? target.label}: ${String(settled.status)}.`,
          });
          return;
        }
        if (settled?.timedOut !== true) return;
      }
    } catch {
      if (epoch === this.#epoch)
        this.#transport?.send({
          type: "session.commentary.append",
          delegation_id: null,
          content: "Could not retrieve the agent's final status. Check the thread for its result.",
        });
    }
  }
  async confirm(accepted: boolean) {
    const pending = this.#state.confirmation;
    if (!pending || !this.#sessionId || !this.#state.target) return;
    const epoch = this.#epoch;
    clearTimeout(this.#confirmationTimer);
    this.#update({ confirmation: null });
    try {
      const result = await this.dependencies.confirm(this.#state.target.environmentId, {
        sessionId: this.#sessionId,
        callId: pending.callId,
        accepted,
      });
      if (epoch === this.#epoch) this.#output(pending.callId, result);
    } catch {
      if (epoch === this.#epoch) {
        this.#output(pending.callId, {
          status: "completed",
          output: '{"error":"Could not confirm this action."}',
        });
        this.#toolState(pending.callId, {
          status: "failed",
          output: "Could not confirm this action.",
        });
      }
    }
  }
}
