import assert from "node:assert/strict";
import test from "node:test";
import { fastModeControl } from "./commands.mjs";

const ready = { supported: true, writable: true };
const off = { available: true, enabled: false };
test("fast mode requires explicit metadata and command support", () => {
  for (const mode of [undefined, null, {}, { available: true }, { available: false, enabled: false }]) {
    assert.equal(fastModeControl(mode, ready).disabled, true);
    assert.equal(fastModeControl(mode, ready).pressed, false);
  }
  assert.equal(fastModeControl(null, ready).text, "Fast: unknown");
  assert.equal(fastModeControl(off, { writable: true }).disabled, true);
  assert.equal(fastModeControl(off, ready).disabled, false);
});
test("busy/read-only and refreshing controls cannot toggle", () => {
  assert.equal(fastModeControl(off, { supported: true, writable: false }).disabled, true);
  const pending = fastModeControl(off, { ...ready, refreshing: true });
  assert.equal(pending.disabled, true);
  assert.equal(pending.pressed, false, "waiting does not optimistically enable billing");
  assert.equal(pending.text, "Fast: refreshing...");
});
test("only confirmed metadata changes the displayed mode", () => {
  assert.equal(fastModeControl(off, ready).text, "Fast: off");
  const on = fastModeControl({ available: true, enabled: true }, ready);
  assert.equal(on.text, "Fast: on");
  assert.equal(on.pressed, true);
  assert.equal(on.disabled, false);
  assert.match(on.help, /New parent sessions start off/);
  assert.match(on.help, /subagents inherit/);
});

// Exercise the actual click/dispatch guards without a browser dependency.
import { readFileSync } from "node:fs";
import vm from "node:vm";
const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
function harness() {
  const nodes = new Map();
  const sandbox = {
    current: null, epoch: 1, readOnly: false, settingsTarget: null,
    active: (ctx) => sandbox.current === ctx,
    $: (id) => {
      if (!nodes.has(id)) nodes.set(id, { close() {}, addEventListener(_, fn) { this.click = fn; } });
      return nodes.get(id);
    },
    updateControls() {}, requestRefresh() {}, report(error) { throw error; },
    calls: [], rpc: async (ctx, body, write, nativeId) => { sandbox.calls.push({ ctx, body, write, nativeId }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf('function canWrite('), source.indexOf('function canExportConversation('))
    + source.slice(source.indexOf('async function runSettingsCommand('), source.indexOf('for (const id of ["default-model", "default-thinking", "default-auto"])')), sandbox);
  sandbox.click = () => nodes.get('fast-mode').click();
  return sandbox;
}
function session(id) {
  return { meta: { nativeSessionId: id, status: "running", fastMode: { available: true, enabled: false } },
    ready: true, online: true, state: {}, record: { forbidden: new Set(), draft: { text: "keep", images: ["image"] } } };
}
test("active-session click needs no Settings/catalog, excludes draft/images, and keeps A/B isolated", async () => {
  const h = harness(), a = session("a"), b = session("b");
  h.current = a;
  await h.click();
  assert.equal(h.calls[0].ctx, a);
  assert.equal(h.calls[0].nativeId, "a");
  assert.equal(h.calls[0].write, true);
  assert.equal(JSON.stringify(h.calls[0].body), '{"type":"prompt","message":"/fast on"}');
  assert.equal(a.meta.fastMode.enabled, false, "acceptance is not confirmation");
  a.meta.fastMode.enabled = true; a.fastModeRefresh = null; // confirmed metadata
  h.current = b;
  assert.equal(fastModeControl(h.current.meta.fastMode, ready).pressed, false);
  h.current = a;
  assert.equal(fastModeControl(h.current.meta.fastMode, ready).pressed, true);
  await h.click();
  assert.equal(h.calls[1].body.message, "/fast off");
  assert.deepEqual(a.record.draft, { text: "keep", images: ["image"] });
});
test("Fast can switch mid-stream without interrupting or steering the run", async () => {
  const h = harness(), a = session("a"); h.current = a;
  a.state.isStreaming = true; a.state.pendingMessageCount = 2;
  assert.equal(h.canChangeConversation(a), false, "other settings still require idle");
  await h.click();
  assert.deepEqual(h.calls.map(({ body }) => JSON.stringify(body)), ['{"type":"prompt","message":"/fast on"}']);
  assert.equal(a.state.isStreaming, true);
  assert.equal(a.meta.fastMode.enabled, false, "wait for confirmed metadata");
});
test("actual fast click rejects busy, read-only, unknown, unavailable and refreshing sessions", async () => {
  const guards = [
    (h, a) => { h.readOnly = true; },
    (h, a) => { a.state.isCompacting = true; },
    (h, a) => { a.meta.promptPending = true; },
    (h, a) => { a.record.readingImages = true; },
    (h, a) => { a.record.settingsBusy = true; },
    (h, a) => { a.meta.fastMode = null; },
    (h, a) => { a.meta.fastMode.available = false; },
    (h, a) => { a.fastModeRefresh = {}; },
    (h, a) => { a.record.forbidden.add("prompt"); },
  ];
  for (const guard of guards) {
    const h = harness(), a = session("a"); h.current = a; guard(h, a);
    await h.click(); assert.equal(h.calls.length, 0);
  }
});
test("combined defaults closes Settings before dispatch, locks writes and preserves composer draft", async () => {
  const h = harness(), a = session("a");
  h.current = a;
  a.commands = [{ name: "agentbox-defaults" }];
  h.settingsTarget = { ctx: a, nativeId: "a" };
  let closed = false, release;
  h.$("settings-dialog").close = () => { closed = true; h.settingsTarget = null; };
  h.rpc = async (ctx, body, write, nativeId) => {
    assert.equal(closed, true, "confirmation must not be obscured by Settings");
    assert.equal(a.record.settingsBusy, true);
    assert.equal(a.record.sending, true);
    h.calls.push({ ctx, body, write, nativeId });
    await new Promise((resolve) => { release = resolve; });
  };
  const saving = h.runSettingsCommand("agentbox-defaults", "save Provider/Org/Target max on");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].nativeId, "a");
  assert.equal(JSON.stringify(h.calls[0].body), '{"type":"prompt","message":"/agentbox-defaults save Provider/Org/Target max on"}');
  await h.runSettingsCommand("agentbox-defaults", "save p/m low off", { ctx: a, nativeId: "a" });
  assert.equal(h.calls.length, 1, "cannot dispatch concurrent save");
  release(); await saving;
  assert.equal(a.record.settingsBusy, false);
  assert.equal(a.record.sending, false);
  assert.deepEqual(a.record.draft, { text: "keep", images: ["image"] });
});
test("combined defaults command fails closed for stale targets or undiscovered commands", async () => {
  for (const commands of [undefined, [], [{ name: "agentbox-defaults" }]]) {
    const h = harness(), a = session("a");
    h.current = a; a.commands = commands;
    await h.runSettingsCommand("agentbox-defaults", "save p/m high off", { ctx: a, nativeId: commands?.length ? "stale" : "a" });
    assert.equal(h.calls.length, 0);
  }
});
