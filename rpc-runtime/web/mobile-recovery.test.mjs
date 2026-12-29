import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
function harness() {
  const window = new EventTarget(), document = new EventTarget();
  document.hidden = false;
  const record = { draft: { text: "unsent draft", images: ["image"] } };
  const calls = { activations: 0, lists: 0, folders: 0, polls: 0, pane: 0, controls: 0, network: null };
  const h = vm.createContext({
    window, document, token: "memory-only-fixture", login: { open: false },
    current: { meta: { id: "selected" }, record, online: true, controller: new AbortController() },
    Date: { now: () => 10_000 }, AbortController,
    sessionPoll: null, folderPoll: null, clearTimeout,
    parkedBrowserPanes: new Map([["other", {}]]), discardParkedBrowser: id => h.parkedBrowserPanes.delete(id),
    $: () => h.login,
    active: (ctx) => !ctx.controller.signal.aborted,
    activate: (meta, options) => {
      assert.deepEqual({ ...options }, { reconnect: true });
      calls.activations++;
      h.current = { meta, record, controller: new AbortController(), online: false };
    },
    renderSessions() {}, updateControls() { calls.controls++; },
    refreshSessions() { calls.lists++; }, refreshFolders() { calls.folders++; },
    scheduleSessionPoll() { calls.polls++; },
    closeContextPane(options) { assert.equal(options.remember, true); calls.pane++; },
    setNetwork(status, label) { calls.network = [status, label]; },
  });
  vm.runInContext(source.slice(source.indexOf("let lastRecovery = 0;"), source.indexOf('logout("", { clearRemembered: false')), h);
  return { h, calls, record, emit: (type, fields = {}, target = window) => target.dispatchEvent(Object.assign(new Event(type), fields)) };
}

test("offline disables the old connection and online reconnects once without losing the draft", () => {
  const { h, calls, record, emit } = harness();
  const old = h.current;
  emit("offline");
  assert.equal(old.controller.signal.aborted, true);
  assert.equal(old.online, false);
  assert.deepEqual(calls.network, ["reconnecting", "Offline"]);
  emit("online"); emit("focus"); emit("visibilitychange", {}, h.document);
  assert.equal(calls.activations, 1, "coalesces mobile wake-up events");
  assert.equal(h.current.record, record);
  assert.equal(record.draft.text, "unsent draft");
  assert.deepEqual(record.draft.images, ["image"]);
});

test("cached-page suspension keeps auth and restores the stream on pageshow", () => {
  const { h, calls, record, emit } = harness();
  emit("pagehide", { persisted: true });
  assert.equal(h.token, "memory-only-fixture");
  assert.equal(h.login.open, false);
  assert.equal(h.current.controller.signal.aborted, true);
  assert.equal(calls.pane, 1);
  assert.equal(h.parkedBrowserPanes.size, 0);
  emit("pageshow", { persisted: true });
  assert.equal(calls.activations, 1);
  assert.equal(calls.polls, 1);
  assert.equal(h.current.record, record);
});

test("foreground return replaces a silently stale stream even while browser reports online", () => {
  const { h, calls, emit } = harness();
  h.document.hidden = true;
  emit("visibilitychange", {}, h.document);
  assert.equal(calls.activations, 0);
  h.document.hidden = false;
  emit("visibilitychange", {}, h.document);
  assert.equal(calls.activations, 1);
});

test("recovery cannot run while logged out, hidden or still authenticating", () => {
  for (const state of ["logged-out", "hidden", "authenticating"]) {
    const { h, calls, emit } = harness();
    if (state === "logged-out") h.token = "";
    if (state === "hidden") h.document.hidden = true;
    if (state === "authenticating") h.login.open = true;
    emit("online"); emit("pageshow", { persisted: true });
    assert.equal(calls.activations, 0);
    assert.equal(calls.lists, 0);
  }
});
