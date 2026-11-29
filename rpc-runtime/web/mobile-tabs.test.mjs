import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
function harness() {
  const document = { activeElement: null }, calls = { selected: [], closed: [], dismissed: 0 };
  class Node {
    constructor(tag, className = "", text = "") {
      this.tag = tag; this.textContent = text; this.dataset = {}; this.children = []; this.attrs = {};
      this.classes = new Set(className.split(" ").filter(Boolean)); this.scrollTop = 0;
      this.classList = { contains: (key) => this.classes.has(key), toggle: (key, value) => value ? this.classes.add(key) : this.classes.delete(key) };
    }
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
    replaceChildren(...nodes) { this.children.forEach((node) => { node.parent = null; }); this.children = []; this.append(...nodes); }
    setAttribute(name, value) { this.attrs[name] = value; }
    addEventListener(name, handler) { this[name] = handler; }
    contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
    closest(selector) { return this.classes.has(selector.slice(1)) ? this : this.parent?.closest(selector); }
    querySelector(selector) {
      for (const child of this.children) {
        if (child.classes.has(selector.slice(1))) return child;
        const nested = child.querySelector(selector); if (nested) return nested;
      }
      return null;
    }
    focus() { document.activeElement = this; }
  }
  const nodes = new Map();
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, new Node("div")); return nodes.get(id); };
  $("tabs-dialog").open = false;
  $("tabs-dialog").close = () => { calls.dismissed++; $("tabs-dialog").open = false; };
  const h = vm.createContext({
    $, document, openTabs: ["one", "two"], current: { id: "one" },
    sessions: [
      { id: "one", name: "Current title", profile: "project", activity: "idle" },
      { id: "two", name: "<script>Not HTML</script>", profile: "other", activity: "waiting_action" },
    ],
    attention: { activity: (meta) => meta.activity }, displayTitle: (meta) => meta.name,
    activityLabel: (meta) => meta.activity === "waiting_action" ? "Waiting for user action" : "Idle",
    element: (...args) => new Node(...args), activate: (meta) => calls.selected.push(meta), closeTab: (id) => calls.closed.push(id),
  });
  vm.runInContext(source.slice(source.indexOf("function closeMobileTabs()"), source.indexOf('$("open-tabs").addEventListener')), h);
  return { h, $, calls, document, render: () => h.renderMobileTabs() };
}

test("compact button tracks count/attention without mounting a closed sheet", () => {
  const { h, $, render } = harness(); render();
  assert.equal($("open-tabs-count").textContent, "2");
  assert.equal($("open-tabs").attrs["aria-label"], "Open tabs (2)");
  assert.equal($("open-tabs").dataset.attention, "true");
  assert.equal($("mobile-tabs").children.length, 0);
  h.openTabs = []; render();
  assert.equal($("open-tabs").disabled, true);
  assert.equal($("open-tabs-count").textContent, "0");
});

test("sheet renders readable text, current state, activity and separate close targets", () => {
  const { $, render } = harness(); $("tabs-dialog").open = true; render();
  const [first, second] = $("mobile-tabs").children;
  assert.equal(first.dataset.id, "one");
  assert.equal(first.classes.has("active"), true);
  assert.equal(first.children[0].attrs["aria-current"], "page");
  assert.equal(first.children[0].children[1].children[1].textContent, "Current · project · Idle");
  assert.equal(second.children[0].children[1].children[0].textContent, "<script>Not HTML</script>");
  assert.equal(second.children[0].children[1].children[1].textContent, "other · Waiting for user action");
  assert.equal(second.dataset.activity, "waiting_action");
  assert.equal(second.children[1].attrs["aria-label"], "Close tab: <script>Not HTML</script>");
});

test("selection dismisses before navigating; close only closes that tab", () => {
  const { $, calls, render } = harness(); $("tabs-dialog").open = true; render();
  const second = $("mobile-tabs").children[1];
  second.children[1].click();
  assert.deepEqual(calls.closed, ["two"]); assert.deepEqual(calls.selected, []);
  assert.equal($("tabs-dialog").open, true);
  second.children[0].click();
  assert.equal($("tabs-dialog").open, false);
  assert.equal(calls.selected[0].id, "two");
});

test("polls preserve scroll/focus and removing a focused tab selects the adjacent close target", () => {
  const { h, $, document, render } = harness(); $("tabs-dialog").open = true; render();
  $("mobile-tabs").scrollTop = 91;
  $("mobile-tabs").children[0].children[1].focus();
  render();
  assert.equal(document.activeElement, $("mobile-tabs").children[0].children[1]);
  h.openTabs = ["two"]; render();
  assert.equal(document.activeElement, $("mobile-tabs").children[0].children[1]);
  assert.equal($("mobile-tabs").children[0].dataset.id, "two");
  assert.equal($("mobile-tabs").scrollTop, 91);
});

test("closing the last tab dismisses the sheet and disables its toggle", () => {
  const { h, $, calls, render } = harness(); $("tabs-dialog").open = true; render();
  h.openTabs = []; render();
  assert.equal(calls.dismissed, 1);
  assert.equal($("tabs-dialog").open, false);
  assert.equal($("open-tabs").disabled, true);
});

test("phone-only wiring keeps desktop navigation and handles dialog dismissal", () => {
  assert.match(source, /if \(!phoneLayout\.matches \|\| !openTabs\.length\) return;/);
  assert.match(source, /phoneLayout\.addEventListener\("change", \(\) => \{\s*closeMobileTabs\(\)/);
  assert.match(source, /function logout\([^]*?closeMobileTabs\(\)/);
  assert.match(source, /tabs-dialog"\)\.addEventListener\("close"/);
});
