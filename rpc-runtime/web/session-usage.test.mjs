import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { mountSessionUsage } from "./session-usage.mjs";
import { createTransport } from "./transport.mjs";

class Node extends EventTarget {
  children = [];
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this[name] = value; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  click() { this.dispatchEvent(new Event("click")); }
  get text() { return this.textContent ?? this.children.map(child => child.text).join(" "); }
}

const totals = { input: 12, output: 34, cacheRead: 56, cacheWrite: 78, totalTokens: 180, cost: 0.001 };
const usage = {
  nativeSessionId: "native", main: totals, children: [{ taskId: "task-1", role: "worker", ...totals }],
  models: [{ model: "<model>", ...totals }], total: { ...totals, totalTokens: 12345, cost: 1.25 }, incomplete: false,
};

function harness(t) {
  globalThis.document = { createElement: () => new Node() };
  t.after(() => { delete globalThis.document; });
  const nodes = {}, $ = id => nodes[id] ??= new Node();
  const calls = [], errors = [], refreshes = [];
  const api = createTransport(() => "test", (path, options) => new Promise(resolve => {
    calls.push({ path, ...options, respond: (data = usage, status = 200) => resolve(Response.json(data, { status })) });
  }));
  const render = mountSessionUsage({ $, api, active: ctx => !ctx.controller.signal.aborted,
    report: error => errors.push(error.status), requestRefresh: ctx => refreshes.push(ctx) });
  const ctx = { id: "runtime/id", ready: true, controller: new AbortController(), state: { sessionId: "native" }, meta: { nativeSessionId: "native", status: "running" } };
  return { ctx, render, $, calls, errors, refreshes, button: $("session-usage"), dialog: $("usage-dialog"), details: $("usage-breakdown") };
}

test("usage reads on open, settle and dialog refresh, not on each render", async t => {
  const { ctx, render, $, calls, button, dialog, details } = harness(t);
  render(null);
  assert.ok(button.hidden);
  render(ctx);
  render(ctx, true);
  assert.ok(button.hidden);
  render(ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].path, "/v1/sessions/runtime%2Fid/usage");
  assert.equal(calls[0].headers["X-Pi-Session-Id"], "native");
  calls[0].respond(); await setImmediate();
  assert.equal(button.text, "Usage 12.3K · $1.25");
  assert.match(button["aria-label"], /12,345 tokens, estimated \$1.25 USD/);
  button.click();
  assert.ok(dialog.open);
  calls[1].respond({ ...usage, incomplete: true, children: [...usage.children, { taskId: "task-2", unavailable: true }] });
  await setImmediate();
  assert.match($("usage-status").text, /Incomplete/);
  assert.match(details.text, /Combined total Input 12 Output 34 Cache read 56 Cache write 78 Total tokens 12,345 Est. USD \$1.25/);
  assert.match(details.text, /Main session .*\$0.001 Subagent · worker · task-1 .*task-2 Usage unavailable By model <model>/);
  $("usage-refresh").click();
  ctx.usageDirty = true;
  render(ctx); render(ctx);
  assert.equal(calls.length, 4);
  calls[3].respond(); calls[2].respond({}, 401); await setImmediate();
  assert.equal($("usage-status").text, "Usage updated.");
  $("usage-close").click(); assert.ok(!dialog.open);
});

test("replacement, switching and logout discard data and ignore late responses", async t => {
  const { ctx, render, calls, button, dialog, details, errors } = harness(t);
  render(ctx); button.click();
  ctx.meta.nativeSessionId = "replacement";
  render(ctx);
  assert.ok(button.hidden && !dialog.open);
  ctx.state.sessionId = "replacement";
  render(ctx);
  assert.equal(calls[1].headers["X-Pi-Session-Id"], "replacement");
  calls[1].respond({ ...usage, nativeSessionId: "replacement" });
  calls[0].respond({}, 401); await setImmediate();
  assert.deepEqual(errors, []);
  assert.ok(details.text);
  button.click();
  render({ ...ctx, id: "another" });
  assert.equal(details.text, "");
  assert.ok(!dialog.open);
  calls[2].respond({ ...usage, nativeSessionId: "replacement" });
  calls[3].respond(usage); await setImmediate();
  assert.equal(details.text, "");
  button.click(); render(null);
  calls[4].respond({}, 401); await setImmediate();
  assert.ok(button.hidden && !dialog.open);
  assert.deepEqual(errors, []);
});

test("usage failures clear old totals, restrict locally, reconcile stale sessions and report auth rejection", async t => {
  const { ctx, render, calls, button, details, $, errors, refreshes } = harness(t);
  render(ctx); calls[0].respond(); await setImmediate();
  button.click();
  calls[1].respond({}, 403); await setImmediate();
  assert.match($("usage-status").text, /restricted/);
  assert.equal(details.text, "");
  for (const status of [404, 409, 401]) {
    $("usage-refresh").click(); calls.at(-1).respond({}, status); await setImmediate();
    if (status === 404) assert.match($("usage-status").text, /unavailable/);
  }
  assert.deepEqual(refreshes, [ctx]);
  assert.deepEqual(errors, [401]);
});
