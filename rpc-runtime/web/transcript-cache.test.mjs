import assert from "node:assert/strict";
import test from "node:test";
import { applyTranscriptEvent, invalidateTranscript, transcriptCursor } from "./transcript-cache.mjs";

const meta = { nativeSessionId: "native", latestEventId: 9 };
const record = () => ({ messages: [], messagesNativeId: "native", transcriptCursor: 0 });
const end = (role, timestamp, text) => ({ type: "message_end", message: { role, timestamp, content: text } });

test("checkpoints require the same native identity and a valid non-future cursor, including zero", () => {
  assert.equal(transcriptCursor(record(), meta), 0);
  for (const cursor of [null, undefined, -1, "bad", 10]) assert.equal(transcriptCursor({ ...record(), transcriptCursor: cursor }, meta), null);
  assert.equal(transcriptCursor(record(), { ...meta, nativeSessionId: "replacement" }), null);
  assert.equal(transcriptCursor(record(), { ...meta, latestEventId: 0 }), 0);
});

test("completed messages append in event order and overlapping replay preserves authoritative snapshots", () => {
  const r = record();
  for (const event of [end("user", 1, "hello"), end("assistant", 2, "answer"), end("user", 1, "hello")]) applyTranscriptEvent(r, event, 3);
  assert.deepEqual(r.messages.map((message) => message.content), ["hello", "answer"]);
  const tool = { type: "message_end", message: { role: "toolResult", toolCallId: "call", content: [] } };
  applyTranscriptEvent(r, tool, 4); applyTranscriptEvent(r, tool, 4);
  assert.equal(r.messages.length, 3);
  assert.equal(r.transcriptCursor, 0, "mid-turn events do not advance the replay checkpoint");
  applyTranscriptEvent(r, { type: "agent_settled" }, 5);
  assert.equal(r.transcriptCursor, 5);
});

test("colliding message keys retain the snapshot but require authoritative reconciliation", () => {
  const r = record();
  applyTranscriptEvent(r, end("user", 1, "snapshot text"), 1);
  applyTranscriptEvent(r, end("user", 1, "different text with same timestamp"), 2);
  assert.equal(r.messages[0].content, "snapshot text");
  assert.equal(transcriptCursor(r, meta), null);
});

test("missing message identity and history-rewriting events force a full snapshot", () => {
  const events = [
    { type: "message_end" }, { type: "message_end", message: { role: "user", content: "no identity" } },
    ...["compaction_start", "compaction_end", "auto_compaction_end"].map((type) => ({ type })),
    ...["bash", "abort_bash"].map((command) => ({ type: "response", command })),
    { type: "response", command: "prompt", data: { disposition: "handled" } },
    ...["conversation_replacing", "conversation_source_exited", "conversation_changed", "conversation_replace_failed", "protocol_error"].map((event) => ({ type: "supervisor", event })),
  ];
  for (const event of events) {
    const r = record(); applyTranscriptEvent(r, event, 4);
    assert.equal(transcriptCursor(r, meta), null, JSON.stringify(event));
    applyTranscriptEvent(r, { type: "agent_settled" }, 5);
    assert.equal(transcriptCursor(r, meta), null, "settlement cannot repair an invalid checkpoint");
  }
});

test("metadata-only events and nested tool results do not invalidate transcripts", () => {
  const r = record();
  for (const event of [
    { type: "response", command: "set_model" }, { type: "queue_update" },
    { type: "extension_ui_request", method: "confirm" },
    { ...end("toolResult", 3, "nested"), parentToolCallId: "parent" },
  ]) applyTranscriptEvent(r, event, 4);
  assert.equal(transcriptCursor(r, meta), 0);
  assert.equal(r.messages.length, 0);
  invalidateTranscript(r);
  assert.equal(transcriptCursor(r, meta), null);
});
