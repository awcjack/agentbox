import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
function harness() {
  const nodes = new Map();
  const sandbox = {
    settingsTarget: null, calls: [], updateControls() {},
    current: null, canChangeConversation: (ctx) => !ctx.record.settingsBusy,
    drawer() {}, renderModelVisibility() {}, loadCommands: async (ctx) => { ctx.commands = []; },
    runSettingsCommand: (...args) => sandbox.calls.push(args),
    element: () => ({ value: "" }),
    $: (id) => {
      if (!nodes.has(id)) nodes.set(id, {
        value: "", children: [], open: false,
        showModal() { this.open = true; },
        replaceChildren(...children) { this.children = children; this.firstChild = children[0]; },
        append(child) { this.children.push(child); },
        addEventListener(_, handler) { this.handler = handler; },
      });
      return nodes.get(id);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf("function defaultThinkingLevels("), source.indexOf('$("hide-profile-section").addEventListener'))
    + source.slice(source.indexOf('$("default-thinking").addEventListener'), source.indexOf('$("save-default-model").addEventListener')), sandbox);
  sandbox.refreshSettings = (ctx) => {
    sandbox.ctx = ctx;
    vm.runInContext(`{ ${source.slice(source.indexOf('      const supported = ctx.commands?.some'), source.indexOf('      const subagentsSupported ='))} }`, sandbox);
  };
  return sandbox;
}
test("saved model and thinking selectors share a responsive row", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(html, /<div class="default-model-fields">\s*<div>\s*<label for="default-model">[^<]+<\/label>\s*<select id="default-model"><\/select>\s*<\/div>\s*<div>\s*<label for="default-thinking">Default thinking<\/label>\s*<select id="default-thinking" aria-describedby="default-thinking-help"><\/select>\s*<\/div>\s*<\/div>/);
  assert.match(css, /\.default-model-fields\{display:grid;grid-template-columns:minmax\(0,1fr\) 120px;align-items:end;gap:12px\}/);
  assert.match(css, /@media\(max-width:420px\)\{\.default-model-fields\{grid-template-columns:minmax\(0,1fr\);gap:0\}\}/);
});
test("Settings picker includes provider identity and saves directly without set_model", () => {
  const h = harness();
  const ctx = { record: { models: [
    { provider: "openai-codex", id: "Target" },
    { provider: "codex-work", id: "Org/Target" },
  ] }, meta: { defaultModel: { scope: "global", model: { provider: "codex-work", id: "Org/Target" } } } };
  h.settingsTarget = { ctx };
  h.renderDefaultModels(ctx);
  assert.equal(h.$("default-model").value, "codex-work/Org/Target");
  assert.deepEqual(Array.from(h.$("default-model").children, option => option.value), ["", "openai-codex/Target", "codex-work/Org/Target"]);
  h.$("save-selected-default-model").handler();
  assert.deepEqual(h.calls, [["agentbox-defaults", "model codex-work/Org/Target"]]);
  for (const value of ["", "missing/model", "codex-work/Org/Target extra"]) {
    h.$("default-model").value = value;
    h.$("save-selected-default-model").handler();
  }
  assert.equal(h.calls.length, 1, "only a catalog selection can be dispatched");
});
test("opening Settings keeps the modal open without sending a defaults prompt", async () => {
  for (const commands of [undefined, [{ name: "agentbox-defaults" }]]) {
    const h = harness();
    h.current = { record: { models: [] }, meta: { nativeSessionId: "native" }, commands };
    await h.$("settings").handler();
    assert.equal(h.$("settings-dialog").open, true);
    assert.equal(h.settingsTarget.ctx, h.current);
    assert.equal(h.calls.length, 0, "opening settings never sends a prompt or triggers a status notification");
  }
});
test("saved model and thinking appear together without using live session state", () => {
  const h = harness();
  for (const [defaultModel, expected] of [
    [{ model: { provider: "p", id: "saved" }, thinkingLevel: "high" }, "Saved default: p/saved · Thinking: high"],
    [{ model: null, thinkingLevel: null }, "Saved default: unset (Pi chooses) · Thinking: unset (Pi chooses)"],
    [{ model: { provider: "p", id: "legacy" } }, "Saved default: p/legacy · Thinking: unknown"],
    [undefined, "Saved default: unknown · Thinking: unknown"],
  ]) {
    h.renderDefaultModelStatus({ meta: { defaultModel }, state: { model: { provider: "live", id: "current" }, thinkingLevel: "low" } });
    assert.equal(h.$("settings-default-model").textContent, expected);
  }
});
test("unknown saved default never falls back to the session's active model", () => {
  const h = harness();
  h.renderDefaultModels({ record: { models: [{ provider: "p", id: "m" }] }, meta: {}, state: { model: { provider: "p", id: "m" } } });
  assert.equal(h.$("default-model").value, "");
});
test("saved thinking initializes independently of the live model and has no fallback", async () => {
  for (const saved of ["off", "minimal", "low", "medium", "high", "xhigh", "max", null, undefined, "future-level"]) {
    const h = harness();
    h.current = { record: { models: [] }, meta: { nativeSessionId: "native", defaultModel: { thinkingLevel: saved } },
      state: { thinkingLevel: "medium" }, thinkingCatalog: { levels: ["medium"] } };
    await h.$("settings").handler();
    const known = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(saved);
    assert.equal(h.$("default-thinking").value, known ? saved : "");
    assert.deepEqual(Array.from(h.$("default-thinking").children, option => option.value),
      ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    assert.equal(h.calls.length, 0);
  }
});
test("saving default thinking dispatches only whitelisted defaults commands, never live settings", () => {
  const h = harness();
  const state = { thinkingLevel: "low", model: { provider: "p", id: "live" } };
  h.current = { state, thinkingCatalog: { levels: ["low"] } };
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    h.$("default-thinking").value = level;
    h.$("save-default-thinking").handler();
  }
  assert.deepEqual(h.calls, ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(level => ["agentbox-defaults", `thinking ${level}`]));
  for (const value of ["", "unknown", "HIGH", "high extra", "high\n/status"]) {
    h.$("default-thinking").value = value;
    h.$("save-default-thinking").handler();
  }
  assert.equal(h.calls.length, 7);
  assert.deepEqual(state, { thinkingLevel: "low", model: { provider: "p", id: "live" } });
});
test("Settings refresh preserves thinking draft and gates controls; reopen loads saved value", async () => {
  const h = harness();
  const ctx = h.current = { record: { models: [] }, commands: [{ name: "agentbox-defaults" }],
    meta: { nativeSessionId: "native", defaultModel: { thinkingLevel: "high" } }, state: {} };
  await h.$("settings").handler();
  h.$("default-thinking").value = "max";
  ctx.meta.defaultModel.thinkingLevel = "low";
  h.refreshSettings(ctx);
  assert.equal(h.$("default-thinking").value, "max");
  assert.equal(h.$("save-default-thinking").disabled, false);
  for (const commands of [undefined, []]) {
    ctx.commands = commands;
    h.refreshSettings(ctx);
    assert.equal(h.$("default-thinking").disabled, true);
    assert.equal(h.$("save-default-thinking").disabled, true);
  }
  ctx.commands = [{ name: "agentbox-defaults" }];
  ctx.record.settingsBusy = true;
  h.refreshSettings(ctx);
  assert.equal(h.$("save-default-thinking").disabled, true);
  ctx.record.settingsBusy = false;
  h.$("default-thinking").value = "";
  h.refreshSettings(ctx);
  assert.equal(h.$("default-thinking").disabled, false);
  assert.equal(h.$("save-default-thinking").disabled, true);
  await h.$("settings").handler();
  assert.equal(h.$("default-thinking").value, "low");
  assert.equal(h.calls.length, 0);
});
