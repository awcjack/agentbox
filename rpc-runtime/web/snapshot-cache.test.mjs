import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { eventCursor, ApiError, updatePartial } from "./transport.mjs";
import { retryState } from "./retry-state.mjs";
import { transcriptCursor, applyTranscriptEvent, invalidateTranscript } from "./transcript-cache.mjs";

const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
function harness() {
  const meta = { id: "session", nativeSessionId: "native", latestEventId: 2, status: "running", pendingUi: [] };
  const messages = [{ role: "user", timestamp: 1, content: "cached question" }];
  const ctx = { id: "session", meta, record: { messages: [], messagesNativeId: null }, controller: new AbortController(), streamController: new AbortController(), tools: new Map(), state: {}, stateRevision: 0, uiRevision: 0 };
  const calls = [], refreshes = [];
  const h = vm.createContext({
    meta, ctx, calls, enabled: true, eventCursor, ApiError, updatePartial, retryState,
    transcriptCursor, applyTranscriptEvent, invalidateTranscript,
    active: (candidate) => candidate === ctx && h.enabled,
    api: { request: async () => ({ session: { ...meta } }) }, path: () => "/v1/sessions/session",
    rpc: async (_ctx, command) => {
      calls.push(command.type);
      if (command.type === "get_messages") return { messages: structuredClone(messages) };
      if (command.type === "get_state") return { sessionId: "native", isStreaming: false };
      throw new Error("unexpected RPC");
    },
    applyMeta: (ctx, value) => { ctx.meta = value; },
    setNetwork() {}, refreshThinkingLevels() {}, refreshModels() {}, renderModels() {}, renderSessions() {}, scheduleRender() {}, updateControls() {},
    requestRefresh: () => refreshes.push(true), cancelModels() {}, showNotice() {},
  });
  vm.runInContext(source.slice(source.indexOf("async function snapshot("), source.indexOf("function requestRefresh(")), h);
  vm.runInContext(source.slice(source.indexOf("function handleEvent("), source.indexOf("async function runSession(")), h);
  const send = (id, event) => h.handleEvent(ctx, { event: "pi", id: String(id), data: JSON.stringify(event) });
  return { h, ctx, meta, messages, calls, refreshes, send };
}

test("first opening reads history once; reopening and ordinary refresh only read state", async () => {
  const { h, ctx, calls } = harness();
  assert.equal(await h.snapshot(ctx, true), 2);
  assert.equal(ctx.record.transcriptCursor, 2);
  assert.equal(await h.snapshot(ctx, true), 2);
  await h.snapshot(ctx);
  assert.deepEqual(calls, ["get_messages", "get_state", "get_state", "get_state"]);
  assert.equal(ctx.record.messages[0].content, "cached question");
});

test("missed messages replay from checkpoint, without duplicates or write enablement before state reconciliation", async () => {
  const { h, ctx, meta, calls, send } = harness();
  await h.snapshot(ctx, true);
  meta.latestEventId = 5;
  assert.equal(await h.snapshot(ctx, true), 2, "resume from cached cursor, not latest metadata");
  assert.equal(ctx.ready, false);
  ctx.cursor = 2;
  send(3, { type: "message_end", message: { role: "user", timestamp: 1, content: "cached question" } });
  send(4, { type: "message_end", message: { role: "assistant", timestamp: 2, content: "missed answer" } });
  assert.equal(ctx.ready, false);
  send(5, { type: "agent_settled" });
  assert.equal(ctx.replayUntil, null);
  assert.equal(ctx.ready, false, "state snapshot still required after replay");
  await h.snapshot(ctx);
  assert.equal(ctx.ready, true);
  assert.deepEqual(ctx.record.messages.map((message) => message.content), ["cached question", "missed answer"]);
  assert.equal(calls.filter((type) => type === "get_messages").length, 1);
});

test("expired replay, stream gaps and malformed events invalidate history before fallback", async () => {
  for (const frame of [
    { event: "reset", data: "{}" },
    { event: "pi", id: "4", data: '{"type":"agent_settled"}' },
    { event: "pi", id: "3", data: "{" },
  ]) {
    const { h, ctx, calls } = harness(); await h.snapshot(ctx, true); ctx.cursor = 2;
    try { h.handleEvent(ctx, frame); } catch { /* Invalid data forces reset. */ }
    assert.equal(ctx.record.transcriptCursor, null);
    assert.equal(ctx.streamController.signal.aborted, true);
    ctx.reset = false; ctx.streamController = new AbortController();
    await h.snapshot(ctx, true);
    assert.equal(calls.filter((type) => type === "get_messages").length, 2);
  }
});

test("changed native identity, compaction and explicit refresh fall back to authoritative history", async () => {
  for (const cause of ["native", "compaction", "manual"]) {
    const { h, ctx, meta, messages, calls, send } = harness(); await h.snapshot(ctx, true); ctx.cursor = 2;
    if (cause === "native") meta.nativeSessionId = "replacement";
    if (cause === "compaction") send(3, { type: "compaction_end" });
    if (cause === "manual") invalidateTranscript(ctx.record);
    messages.splice(0, messages.length, { role: "user", timestamp: 3, content: "replacement history" });
    await h.snapshot(ctx, true);
    assert.equal(calls.filter((type) => type === "get_messages").length, 2);
    assert.equal(ctx.record.messages[0].content, "replacement history");
  }
});

test("a late full snapshot cannot claim a valid checkpoint across concurrent transcript changes", async () => {
  const { h, ctx } = harness();
  const rpc = h.rpc; let release;
  h.rpc = async (candidate, command) => {
    const result = await rpc(candidate, command);
    if (command.type === "get_messages") await new Promise((resolve) => { release = resolve; });
    return result;
  };
  const pending = h.snapshot(ctx, true);
  while (!release) await Promise.resolve();
  invalidateTranscript(ctx.record); release(); await pending;
  assert.equal(ctx.record.transcriptCursor, null);
  assert.equal(ctx.refreshAgain, true);
});

test("switching away discards late snapshot results without overwriting the cached transcript", async () => {
  const { h, ctx } = harness();
  const rpc = h.rpc; let release;
  h.rpc = async (candidate, command) => {
    const result = await rpc(candidate, command);
    if (command.type === "get_messages") await new Promise((resolve) => { release = resolve; });
    return result;
  };
  const pending = h.snapshot(ctx, true);
  while (!release) await Promise.resolve();
  h.enabled = false; release();
  assert.equal(await pending, null);
  assert.equal(ctx.record.messages.length, 0);
});
