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
  vm.runInContext(source.slice(source.indexOf("function renderDefaultModelStatus("), source.indexOf('$("hide-profile-section").addEventListener'))
    + source.slice(source.indexOf('$("default-model").addEventListener'), source.indexOf('$("save-default-model").addEventListener')), sandbox);
  return sandbox;
}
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
