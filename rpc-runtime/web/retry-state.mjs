// Display-only evidence from the current event-stream connection. Never drives RPCs.
export function retryState(previous, event) {
  if (event.type === "auto_retry_start") {
    const attempt = Number.isInteger(event.attempt) && event.attempt > 0 ? event.attempt : null;
    const maxAttempts = Number.isInteger(event.maxAttempts) && event.maxAttempts >= attempt ? event.maxAttempts : null;
    return { phase: "retrying", attempt, maxAttempts, error: event.errorMessage || "" };
  }
  if (event.type === "message_start" && event.message?.role === "user") return null;
  if (event.type === "message_end" && event.message?.role === "assistant" && event.message.stopReason === "aborted" && previous) {
    return { ...previous, phase: "cancelled" };
  }
  if (event.type === "agent_settled" && previous?.phase === "retrying") {
    return { ...previous, phase: event.aborted ? "cancelled" : "ended" };
  }
  if (event.type !== "auto_retry_end") return previous;
  const error = typeof event.finalError === "string" ? event.finalError.trim() : "";
  if (previous?.phase === "cancelled" || /\b(cancelled|canceled|aborted)\b/i.test(error)) return { phase: "cancelled", error };
  if (event.success === true) return { phase: "recovered" };
  // A false end can also mean cancellation or a new nonretryable failure.
  // Only call it exhaustion when the full observed budget failed with the
  // same error that Pi explicitly scheduled for retry. Otherwise stay neutral.
  const exhausted = previous?.phase === "retrying" && previous.maxAttempts != null
    && previous.attempt === previous.maxAttempts && event.attempt === previous.attempt
    && error && error === previous.error.trim();
  return { phase: exhausted ? "exhausted" : "failed", error };
}

export function retryLabel(state) {
  if (!state) return "";
  if (state.phase === "retrying") return `Retrying${state.attempt ? ` ${state.attempt}${state.maxAttempts ? `/${state.maxAttempts}` : ""}` : ""} · provider request${state.error ? ` — ${state.error}` : ""}`;
  if (state.phase === "recovered") return "Provider request recovered after retry.";
  if (state.phase === "cancelled") return "Provider retry cancelled.";
  if (state.phase === "ended") return "Provider retry ended; outcome unavailable.";
  return `${state.phase === "exhausted" ? "Provider retries exhausted" : "Provider retry failed"}${state.error ? ` — ${state.error}` : "."}`;
}
