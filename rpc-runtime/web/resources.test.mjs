import assert from "node:assert/strict";
import test from "node:test";
import { mountResources } from "./resources.mjs";

const catalog = {
  resourcePresets: [
    { name: "rust", memoryHigh: 8 * 2 ** 30, memoryMax: 12 * 2 ** 30, cpuLimit: 2, cargoJobs: 2 },
    { name: "small", memoryHigh: null, memoryMax: 2 ** 30, cpuLimit: null, cargoJobs: null },
  ],
  resourceDefaults: { project: "rust" },
};
const stats = { resourcePreset: "rust", launchPreset: "rust", currentBytes: 1024, peakBytes: null, oomKills: 0 };

function setup(t, request = () => stats) {
  globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
  t.after(() => { delete globalThis.Option; });
  const nodes = {}, calls = [], notices = [], errors = [];
  const $ = id => nodes[id] ??= {
    addEventListener(event, fn) { this[event === "close" ? "onclose" : event] = fn; },
    replaceChildren(...items) { this.items = items; },
    append(item) { this.items.push(item); },
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose?.(); },
  };
  const ctx = { id: "abc", meta: { status: "running", nativeSessionId: "native" }, record: {}, controller: new AbortController() };
  const auth = new AbortController();
  const ui = mountResources({ $, active: c => !c.controller.signal.aborted, readOnly: () => ctx.readOnly,
    path: (c, suffix) => `/v1/sessions/${c.id}${suffix}`, authSignal: () => auth.signal,
    api: { request(path, options) { calls.push({ path, ...options }); return request(options); } },
    showNotice: message => notices.push(message), report: (...args) => errors.push(args),
  });
  ui.configure(catalog);
  ui.sync(ctx);
  return { ui, $, calls, notices, errors, ctx, auth, submit: () => $("resources-form").submit({ preventDefault() {} }) };
}

test("new sessions reset to project defaults or Shared and omit the field without presets", t => {
  const { ui, $, ctx } = setup(t);
  ui.prepareNew("project");
  assert.deepEqual($("new-preset").items.map(o => o.text), ["Shared", "rust", "small"]);
  assert.deepEqual(ui.newFields(), { resourcePreset: "rust" });
  assert.match($("new-preset-detail").textContent, /12 GiB.*8 GiB.*CPU limit: 2.*Cargo jobs at launch: 2/);
  $("new-preset").value = "small";
  $("new-preset").change();
  assert.doesNotMatch($("new-preset-detail").textContent, /null|throttle/);
  ui.prepareNew("other");
  assert.deepEqual(ui.newFields(), { resourcePreset: null });
  ui.configure({}); ui.sync(ctx);
  assert.deepEqual(ui.newFields(), {});
  assert.ok($("new-resources").hidden && $("session-resources").hidden);
});

test("running resources load and apply Shared or a named preset without changing launch defaults", async t => {
  const { $, ctx, auth, calls, notices, submit } = setup(t, options => ({ ...stats, ...options.body }));
  await $("session-resources").click();
  assert.deepEqual(calls[0], { path: "/v1/sessions/abc/resources", signal: ctx.controller.signal });
  assert.match($("resources-stats").textContent, /1 KiB.*Peak: unavailable.*OOM kills: 0/);
  const select = $("resources-preset");
  assert.equal(select.value, "rust");
  assert.ok($("resources-apply").disabled);
  for (const name of [null, "small"]) {
    select.value = name ?? ""; select.change();
    await submit();
    assert.deepEqual(calls.at(-1), { path: calls[0].path, method: "PUT", nativeSessionId: "native", signal: auth.signal, body: { resourcePreset: name } });
    assert.match($("resources-status").textContent, /At launch: rust/);
    assert.equal(ctx.meta.resourcePreset, name);
  }
  assert.equal(notices.length, 2);
});

test("read-only sessions can inspect unavailable metrics; ended sessions hide the action", async t => {
  const { $, ctx, calls, ui, submit } = setup(t, () => ({ ...stats, currentBytes: null, oomKills: null }));
  ctx.readOnly = true;
  await $("session-resources").click();
  assert.match($("resources-stats").textContent, /Memory: unavailable.*OOM kills: unavailable/);
  assert.ok($("resources-preset").disabled);
  await submit();
  assert.equal(calls.length, 1);
  ctx.meta.status = "exited"; ui.sync(ctx);
  assert.ok($("session-resources").hidden && !$("resources-dialog").open);
});

test("failed updates close the modal and use the session write error handler", async t => {
  const error = new Error("access denied");
  const { $, ctx, errors, submit } = setup(t, options => { if (options.body) throw error; return stats; });
  await $("session-resources").click();
  $("resources-preset").value = ""; $("resources-preset").change();
  await submit();
  assert.equal($("resources-dialog").open, false);
  assert.deepEqual(errors, [[error, ctx, { write: true }]]);
});
