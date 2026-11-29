import { eventCursor, messageKey } from "./transport.mjs";

// Page-memory checkpoints only. Never persist conversation content to storage.
export function transcriptCursor(record, meta) {
  const cursor = eventCursor(record.transcriptCursor), latest = eventCursor(meta.latestEventId);
  return record.messagesNativeId && record.messagesNativeId === meta.nativeSessionId
    && cursor !== null && latest !== null && cursor <= latest ? cursor : null;
}

export function invalidateTranscript(record) {
  record.transcriptCursor = null;
  record.transcriptRevision = (record.transcriptRevision || 0) + 1;
}

export function applyTranscriptEvent(record, event, cursor) {
  if (event.type === "message_end") {
    if (event.parentToolCallId) return;
    const message = event.message;
    const key = message && typeof message.role === "string" ? messageKey(message) : null;
    if (!key) { invalidateTranscript(record); return; }
    // Snapshots may include completed messages beyond their pre-read cursor.
    // Replaying those messages must neither duplicate nor replace the snapshot.
    const previous = record.messages.find((item) => messageKey(item) === key);
    if (previous) {
      // Timestamp collisions or changed completed messages cannot be reconciled
      // safely from events alone. Keep the snapshot and fetch an authoritative one.
      if (JSON.stringify(previous) !== JSON.stringify(message)) invalidateTranscript(record);
    } else {
      record.messages.push(message);
      record.transcriptRevision = (record.transcriptRevision || 0) + 1;
    }
  } else if (event.type?.includes("compaction")
    || (event.type === "response" && (["bash", "abort_bash"].includes(event.command)
      || (event.command === "prompt" && event.data?.disposition === "handled")))
    || (event.type === "supervisor" && ["conversation_replacing", "conversation_source_exited", "conversation_changed", "conversation_replace_failed", "protocol_error"].includes(event.event))) {
    // These operations can rewrite history without complete message_end events.
    invalidateTranscript(record);
  } else if (event.type === "agent_settled" && record.transcriptCursor !== null && record.transcriptCursor !== undefined) {
    // All completed messages before this boundary have been observed. Advancing
    // only at a settled boundary preserves enough events to rebuild live deltas.
    record.transcriptCursor = cursor;
  }
}
