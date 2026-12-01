import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
function harness() {
  const nodes = new Map();
  const sandbox = {
    settingsTarget: null, calls: [], updateControls() {},
    current: null, token: "stub", canChangeConversation: (ctx) => Boolean(ctx && !ctx.record.settingsBusy),
    mountBrowserIdleSettings: () => ({ open() { sandbox.browserSettingsOpened = true; } }), api: {}, report() {},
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
    + source.slice(source.indexOf('for (const id of ["default-model", "default-thinking", "default-auto"])'), source.indexOf('$("save-subagent-cap").addEventListener')), sandbox);
  sandbox.refreshSettings = (ctx) => {
    sandbox.ctx = ctx;
    vm.runInContext(`{ ${source.slice(source.indexOf('      const supported = ctx.commands?.some'), source.indexOf('      const subagentsSupported ='))} }`, sandbox);
  };
  return sandbox;
}
const models = [{ provider: "Provider", id: "Org/Target" }, { provider: "p", id: "other" }];
function context(defaultModel = { model: models[0], thinkingLevel: "high", auto: true }) {
  return { record: { models }, meta: { nativeSessionId: "native", defaultModel }, commands: [{ name: "agentbox-defaults" }], state: {} };
}
test("concise defaults UI keeps model and thinking adjacent with one save action", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(html, /<div class="default-model-fields">\s*<div>\s*<label for="default-model">Model<\/label>\s*<select id="default-model"><\/select>\s*<\/div>\s*<div>\s*<label for="default-thinking">Thinking<\/label>\s*<select id="default-thinking"><\/select>\s*<\/div>\s*<\/div>/);
  assert.match(css, /\.default-model-fields\{display:grid;grid-template-columns:minmax\(0,1fr\) 120px;align-items:end;gap:12px\}/);
  assert.match(css, /@media\(max-width:420px\)\{\.default-model-fields\{grid-template-columns:minmax\(0,1fr\);gap:0\}\}/);
  assert.match(html, /For new sessions only\./);
  assert.match(html, /Auto approves asks; denials still apply\./);
  assert.deepEqual([...html.matchAll(/id="(save-default[^"]*)"/g)].map(m => m[1]), ["save-defaults"]);
  assert.doesNotMatch(html, /settings-default-model|settings-model|show-defaults|default-thinking-help/);
});
test("opening settings initializes all saved values without any prompt", async () => {
  for (const auto of [true, false, undefined]) {
    for (const commands of [undefined, [{ name: "agentbox-defaults" }]]) {
      const h = harness();
      h.current = context({ model: models[0], thinkingLevel: "max", auto });
      h.current.commands = commands;
      await h.$("settings").handler();
      assert.equal(h.$("settings-dialog").open, true);
      assert.equal(h.$("default-model").value, "Provider/Org/Target");
      assert.equal(h.$("default-thinking").value, "max");
      assert.equal(h.$("default-auto").value, auto === undefined ? "" : auto ? "on" : "off");
      assert.equal(h.calls.length, 0);
    }
  }
});
test("settings can open without a running conversation", async () => {
  const h = harness();
  await h.$("settings").handler();
  assert.equal(h.$("settings-dialog").open, true);
  assert.equal(h.$("conversation-settings").hidden, true);
  assert.equal(h.browserSettingsOpened, true);
  assert.equal(h.calls.length, 0);
});
test("save dispatches one atomic command preserving provider case and slash IDs", async () => {
  const h = harness();
  h.current = context();
  await h.$("settings").handler();
  h.$("save-defaults").handler();
  assert.deepEqual(h.calls, [["agentbox-defaults", "save Provider/Org/Target high on"]]);
  for (const [id, values] of [
    ["default-model", ["", "missing/model", "Provider/Org/Target extra", "Provider/Org/Target\n/status"]],
    ["default-thinking", ["", "HIGH", "future", "high extra"]],
    ["default-auto", ["", "unknown", "on extra"]],
  ]) {
    const original = h.$(id).value;
    for (const value of values) {
      h.$(id).value = value;
      h.$("save-defaults").handler();
      h.refreshSettings(h.current);
      assert.equal(h.$("save-defaults").disabled, true);
    }
    h.$(id).value = original;
  }
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.current.state, {});
});
test("unknown or unset metadata never falls back to live settings", async () => {
  for (const saved of [undefined, { model: null, thinkingLevel: null }, { thinkingLevel: "future" }]) {
    const h = harness();
    h.current = context(saved);
    // Avoid the fixture's default argument when testing absent metadata.
    h.current.meta.defaultModel = saved;
    h.current.state = { model: models[0], thinkingLevel: "high" };
    await h.$("settings").handler();
    h.refreshSettings(h.current);
    for (const id of ["default-model", "default-thinking", "default-auto"]) assert.equal(h.$(id).value, "");
    assert.equal(h.$("save-defaults").disabled, true);
    h.$("save-defaults").handler();
    assert.equal(h.calls.length, 0);
  }
});
test("refresh preserves all drafts; reopen reads saved metadata; busy and unsupported lock controls", async () => {
  const h = harness(), ctx = h.current = context();
  await h.$("settings").handler();
  h.$("default-model").value = "p/other";
  h.$("default-thinking").value = "low";
  h.$("default-auto").value = "off";
  ctx.meta.defaultModel = { model: models[0], thinkingLevel: "max", auto: true };
  h.renderDefaultModels(ctx);
  h.refreshSettings(ctx);
  assert.equal(h.$("default-model").value, "p/other");
  assert.equal(h.$("default-thinking").value, "low");
  assert.equal(h.$("default-auto").value, "off");
  assert.equal(h.$("save-defaults").disabled, false);
  for (const commands of [undefined, []]) {
    ctx.commands = commands;
    h.refreshSettings(ctx);
    for (const id of ["default-model", "default-thinking", "default-auto", "save-defaults"]) assert.equal(h.$(id).disabled, true);
  }
  ctx.commands = [{ name: "agentbox-defaults" }];
  ctx.record.settingsBusy = true;
  h.refreshSettings(ctx);
  for (const id of ["default-model", "default-thinking", "default-auto", "save-defaults"]) assert.equal(h.$(id).disabled, true);
  ctx.record.settingsBusy = false;
  h.$("default-model").value = "";
  h.renderDefaultModels(ctx);
  assert.equal(h.$("default-model").value, "", "blank model draft is not replaced on refresh");
  await h.$("settings").handler();
  assert.equal(h.$("default-model").value, "Provider/Org/Target");
  assert.equal(h.$("default-thinking").value, "max");
  assert.equal(h.$("default-auto").value, "on");
  assert.equal(h.calls.length, 0);
});
