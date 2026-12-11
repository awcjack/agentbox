import assert from "node:assert/strict";
import test from "node:test";
import { mountProjectMcp } from "./project-mcp.mjs";

function fixture(request) {
  class Node {
    ownerDocument = { createElement: () => new Node() };
    children = [];
    listeners = new Map();
    append(...children) { this.children.push(...children); }
    replaceChildren() { this.children = []; }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    setAttribute() {}
    fire(type) { return this.listeners.get(type)({ preventDefault() {} }); }
  }
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, new Node());
    return nodes.get(id);
  };
  const auth = new AbortController(), trigger = {}, unauthorized = [], focus = [];
  const editor = mountProjectMcp($, {
    request, onUnauthorized: (error) => unauthorized.push(error), restoreFocus: (node) => focus.push(node),
  });
  const open = (profile, authSignal = auth.signal) => editor.open(profile, { authSignal, trigger });
  const rows = () => $("project-mcp-servers").children.map(({ children: [legend, allLabel, namesLabel] }) => ({
    legend: legend.textContent, all: allLabel.children[0], names: namesLabel.children[1],
  }));
  return { $, auth, open, rows, unauthorized, focus, trigger, syncProfiles: editor.syncProfiles };
}

const settings = {
  servers: ["docs", "dev", "untouched"],
  hidden: [{ server: "docs", tools: ["Find.Name", "name:raw"] }, { server: "retired", tools: null }],
};

test("renders configured and saved-only servers, serializes exact names and all, and resets on explicit save", async () => {
  const writes = [];
  const f = fixture(async (url, { method, body }) => {
    assert.equal(url, "/v1/project-mcp?profile=Project%20%26%20Other%2B");
    if (!method) return settings;
    assert.equal(method, "PUT");
    writes.push(body);
    return { servers: settings.servers, hidden: body.hidden };
  });
  await f.open("Project & Other+");
  assert.equal(f.$("project-mcp-profile").textContent, "Project & Other+");
  const [docs, dev, , retired] = f.rows();
  assert.deepEqual(f.rows().map(({ legend }) => legend), ["docs", "dev", "untouched", "retired (saved entry)"]);
  assert.equal(docs.names.value, "Find.Name\nname:raw");
  assert.equal(retired.all.checked, true);
  assert.equal(retired.names.disabled, true);
  docs.names.value = "Find.Name\r\nfind.name\n\nFind.Name\nname:raw";
  dev.all.checked = true;
  dev.all.fire("change");
  assert.equal(dev.names.disabled, true);
  await f.$("project-mcp-form").fire("submit");
  assert.deepEqual(writes, [{ hidden: [
    { server: "docs", tools: ["Find.Name", "find.name", "name:raw"] }, { server: "dev", tools: null }, { server: "retired", tools: null },
  ] }]);
  assert.match(f.$("project-mcp-status").textContent, /Saved for future/);
  f.$("reset-project-mcp").fire("click");
  assert.equal(writes.length, 1, "clearing only changes the draft");
  await f.$("project-mcp-form").fire("submit");
  assert.deepEqual(writes[1], { hidden: [] });
  f.$("project-mcp-dialog").fire("cancel");
  assert.deepEqual(f.focus, [f.trigger]);
});

test("ignores stale reads after project switches and auth changes, and aborts in-flight writes", async () => {
  const requests = [];
  const f = fixture((url, opts) => new Promise((resolve, reject) => requests.push({ url, ...opts, resolve, reject })));
  const first = f.open("old");
  assert.match(f.$("project-mcp-status").textContent, /Loading/);
  assert.equal(f.$("save-project-mcp").disabled, true);
  f.syncProfiles(["old", "new"], "new");
  assert.equal(requests[0].signal.aborted, true);
  const second = f.open("new");
  requests[0].reject({ status: 401 });
  await first;
  assert.deepEqual(f.unauthorized, []);
  assert.equal(f.$("project-mcp-profile").textContent, "new");
  requests[1].resolve(settings);
  await second;
  const saving = f.$("project-mcp-form").fire("submit");
  assert.equal(requests[2].url, "/v1/project-mcp?profile=new");
  assert.match(f.$("project-mcp-status").textContent, /Saving/);
  assert.equal(f.$("save-project-mcp").disabled, true);
  f.$("project-mcp-dialog").fire("cancel");
  assert.equal(f.$("project-mcp-dialog").open, true, "Escape does not dismiss a pending save");
  await f.$("project-mcp-form").fire("submit");
  assert.equal(requests.length, 3, "no concurrent PUT");
  f.auth.abort();
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(f.$("project-mcp-dialog").open, false);
  requests[2].resolve(settings);
  await saving;
  assert.equal(f.$("project-mcp-profile").textContent, "");
  assert.deepEqual(f.rows(), []);
});

test("keeps settings read-only after a rejected save and reports load and authorization failures", async () => {
  let readError, writes = 0;
  const f = fixture(async (_, { method }) => {
    if (method === "PUT") { writes++; throw { status: 403 }; }
    if (readError) throw readError;
    return settings;
  });
  await f.open("project");
  await f.$("project-mcp-form").fire("submit");
  assert.match(f.$("project-mcp-error").textContent, /token cannot save/);
  assert.equal(f.$("save-project-mcp").disabled, true);
  assert.equal(f.rows()[0].names.disabled, true);
  await f.$("project-mcp-form").fire("submit");
  assert.equal(writes, 1);
  readError = { status: 403 };
  await f.open("project");
  assert.match(f.$("project-mcp-error").textContent, /token cannot view/);
  assert.deepEqual(f.rows(), []);
  readError = { status: 401 };
  await f.open("project");
  assert.deepEqual(f.unauthorized, [readError]);
});
