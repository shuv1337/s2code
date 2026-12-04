const maxLineLength = 4096;
const transportError =
  /^(?:Error: )?(?:RetriableError: .+|ConnectError: \[(?:unavailable|aborted|deadline_exceeded)\].*)$/;
const serverError = "Something went wrong communicating with the server. Please try again.";

export function cursorTransportFailureMessage(text: string): string | undefined {
  const message = text.trimEnd();
  return transportError.test(message) || message === serverError ? message : undefined;
}

interface ReplyState {
  disqualified: boolean;
  failure: string | undefined;
}

function consumeLine(state: ReplyState, line: string) {
  if (state.disqualified) return;
  const text = line.trimEnd();
  const diagnostic = cursorTransportFailureMessage(text);
  if (diagnostic !== undefined) {
    state.failure = diagnostic;
  } else if (text.trim() !== "" && !(state.failure && /^\s+at\s/.test(text))) {
    // Classify only whole-item dumps; explanations may quote the same diagnostic.
    state.disqualified = true;
    state.failure = undefined;
  }
}

export class CursorTransportFailure {
  private state: ReplyState = { disqualified: false, failure: undefined };
  private line = "";

  push(text: string) {
    for (const [index, part] of text.split("\n").entries()) {
      if (this.state.disqualified) return;
      if (index > 0) {
        consumeLine(this.state, this.line);
        this.line = "";
      }
      if (this.line.length + part.length > maxLineLength) {
        this.state.disqualified = true;
        this.state.failure = undefined;
        this.line = "";
        return;
      }
      this.line += part;
    }
  }

  get failure() {
    const state = { ...this.state };
    consumeLine(state, this.line);
    return state.failure;
  }
}
