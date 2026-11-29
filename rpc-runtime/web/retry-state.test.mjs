import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { retryState, retryLabel } from "./retry-state.mjs";
import { eventCursor } from "./transport.mjs";
import { applyTranscriptEvent, invalidateTranscript } from "./transcript-cache.mjs";

const start = (attempt = 1) => ({ type: "auto_retry_start", attempt, maxAttempts: 3, errorMessage: "WebSocket closed 1012" });
const end = (finalError = "WebSocket closed 1012", attempt = 3) => ({ type: "auto_retry_end", success: false, attempt, finalError });

test("provider retry progress, recovery, and evidenced exhaustion", () => {
  let state = retryState(null, start());
  assert.match(retryLabel(state), /^Retrying 1\/3/);
  state = retryState(state, { type: "agent_end", willRetry: true });
  assert.equal(state.phase, "retrying");
  assert.match(retryLabel(retryState(state, { type: "auto_retry_end", success: true, attempt: 1 })), /recovered/);
  state = retryState(state, start(3));
  assert.match(retryLabel(retryState(state, end())), /retries exhausted/);
  assert.equal(retryState(state, { type: "message_start", message: { role: "user" } }), null);
});

test("cancellation, nonretryable final errors, missing evidence and settlement are not exhaustion", () => {
  const state = retryState(null, start(3));
  for (const error of ["Retry cancelled", "Request aborted", "Invalid API key", "context overflow", ""]) {
    assert.doesNotMatch(retryLabel(retryState(state, end(error))), /exhausted|recovered/);
  }
  assert.equal(retryState(null, end()).phase, "failed", "reconnect without observed starts has no budget evidence");
  assert.equal(retryState(retryState(null, start()), end()).phase, "failed");
  assert.equal(retryState(state, end("WebSocket closed 1012", 2)).phase, "failed");
  const aborted = retryState(state, { type: "message_end", message: { role: "assistant", stopReason: "aborted" } });
  assert.equal(retryState(aborted, { type: "auto_retry_end", success: true }).phase, "cancelled");
  assert.equal(retryState(state, { type: "agent_settled", aborted: true }).phase, "cancelled");
  assert.equal(retryState(state, { type: "agent_settled", aborted: false }).phase, "ended");
});

test("retry event wiring updates display without RPC writes or raw error notices", () => {
  const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
  const ctx = { cursor: 0, streamController: new AbortController(), record: { messages: [] } };
  const sandbox = { active: () => true, eventCursor, retryState, applyTranscriptEvent, invalidateTranscript, scheduleRender() {}, requestRefresh() {} };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf("function handleEvent("), source.indexOf("async function runSession(")), sandbox);
  let id = 0;
  const send = event => sandbox.handleEvent(ctx, { event: "pi", id: String(++id), data: JSON.stringify(event) });
  send(start());
  assert.equal(ctx.retry.phase, "retrying");
  send({ type: "auto_retry_end", success: true, attempt: 1 });
  assert.equal(ctx.retry.phase, "recovered");
  send(start(3)); send(end());
  assert.equal(ctx.retry.phase, "exhausted");
  const run = source.slice(source.indexOf("async function runSession("), source.indexOf("async function runSession(") + 1800);
  assert.ok(run.indexOf("ctx.retry = null") < run.indexOf("await snapshot(ctx, true)"), "reconnect discards unsupported retry state before snapshot");
});
