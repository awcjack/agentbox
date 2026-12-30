import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { restartedTabs } from "./tab-storage.mjs";

const source = readFileSync(new URL("./app.mjs", import.meta.url), "utf8");
function harness(request) {
  const filter = {
    value: "old", children: [],
    replaceChildren(...children) { this.children = children; this.value = children[0].value; },
    append(child) { this.children.push(child); },
  };
  const h = {
    restartedTabs, openTabs: [], records: new Map(),
    record(id) { if (!h.records.has(id)) h.records.set(id, {}); return h.records.get(id); },
    activate(meta, options) { h.current = { id: meta.id, record: h.record(meta.id), reconnect: options.reconnect }; },
    resources: { configure(result) { h.catalog = result; } },
    profiles: ["old"], profileRoots: new Map([["old", "/old"]]),
    epoch: 1, listVersion: 0, auth: new AbortController(), sessions: [], history: [], historyCursors: new Map(),
    current: { record: { draft: { text: "unsent", images: ["image"] } } },
    calls: [], notices: [], errors: [], renders: 0, folders: 0,
    api: { request: async (path, options) => { h.calls.push(path); return request(path, options); } },
    $: () => filter,
    element: (_tag, _class, text) => ({ textContent: text, value: text }),
    updateControls() {}, renderSessions() { h.renders++; },
    refreshFolders() { h.folders++; },
    showNotice(message) { h.notices.push(message); },
    report(error) { h.errors.push(error); if (error.status === 401) h.epoch++; },
  };
  vm.createContext(h);
  vm.runInContext(source.slice(source.indexOf("async function refreshProjects("), source.indexOf("function renderModels(")), h);
  return { h, filter };
}
const catalog = (path) => {
  if (path === "/v1/profiles") return { profiles: ["old", "new", "new"] };
  if (path === "/v1/folders") return { roots: [{ profile: "new", path: "/workspace/new" }, { profile: "bad", path: "relative" }] };
  if (path === "/v1/sessions") return { sessions: [{ id: "live", profile: "old" }] };
  return { sessions: [{ id: "saved", profile: "new" }] };
};

test("supervisor restart reconnects the selected tab with its unsent draft, not its outstanding requests", async () => {
  const { h } = harness(() => ({ sessions: [] }));
  h.current.id = "before";
  h.current.record.promptRequest = { id: "pending" };
  h.records.set("before", h.current.record);
  h.openTabs = ["before", "background"];
  h.sessions = h.openTabs.map(id => ({ id, nativeSessionId: `native-${id}`, profile: "old" }));
  const sessionSnapshot = h.sessions.map(s => ({ ...s, id: `new-${s.id}`, restoredFrom: s.id, status: "running" }));
  await h.refreshSessions({ sessionSnapshot });
  assert.deepEqual(h.errors, []);
  assert.deepEqual(Array.from(h.openTabs), ["new-before", "new-background"]);
  assert.equal(h.current.id, "new-before");
  assert.equal(h.current.reconnect, true);
  assert.equal(h.current.record.draft.text, "unsent");
  assert.equal(h.current.record.draft.images[0], "image");
  assert.equal(h.current.record.promptRequest, undefined);
  assert.deepEqual(h.calls, ["/v1/sync?profile=old"]);
});

test("poll reconciles reaped sessions with history before removing their rows", async () => {
  let finishHistory;
  const { h } = harness(path => {
    if (path === "/v1/sessions") return { sessions: [] };
    return new Promise(resolve => { finishHistory = () => resolve({ sessions: [{ id: "native", profile: "old" }] }); });
  });
  h.sessions = [{ id: "runtime", nativeSessionId: "native", profile: "old" }];
  h.token = "fixture"; h.records = new Map(); h.sessionPoll = null;
  h.clearTimeout = () => {};
  h.setTimeout = callback => { h.poll = callback; return 1; };
  vm.runInContext(source.slice(source.indexOf("function scheduleSessionPoll("), source.indexOf("async function refreshProjects(")), h);
  h.scheduleSessionPoll();
  const pending = h.poll();
  while (!finishHistory) await Promise.resolve();
  assert.equal(h.sessions[0].id, "runtime", "row stays visible while history is pending");
  finishHistory(); await pending;
  assert.equal(h.sessions.length, 0);
  assert.equal(h.history[0].id, "native");
  assert.deepEqual(h.calls, ["/v1/sessions", "/v1/sync?profile=old"]);
});

test("history sync merges changes and tombstones, replaces on reset and falls back without a cursor", async () => {
  const replies = [
    { reset: true, cursor: "one", sessions: ["a", "b", "c"].map(id => ({ profile: "old", id })) },
    { reset: false, cursor: "two", deleted: ["b"], sessions: [{ profile: "old", id: "a", pinned: true }] },
    { reset: true, cursor: "three", sessions: [] },
  ];
  const { h } = harness(path => {
    if (replies.length) return replies.shift();
    if (path.startsWith("/v1/sync")) throw Object.assign(new Error("legacy"), { status: 404 });
    return { sessions: [{ profile: "old", id: "legacy" }] };
  });
  const refresh = () => h.refreshSessions({ sessionSnapshot: [] });
  await refresh(); await refresh();
  assert.equal(h.calls[1], "/v1/sync?profile=old&cursor=one");
  assert.deepEqual(Array.from(h.history, s => s.id), ["c", "a"]);
  assert.equal(h.history[1].pinned, true);
  await refresh();
  assert.equal(h.history.length, 0);
  await refresh();
  assert.equal(h.history[0].id, "legacy");
  assert.equal(h.historyCursors.size, 0);
});

test("permanent deletion requires confirmation, sends the selected native ID once, and only forgets a successful purge", async () => {
  const nodes = {}, calls = [];
  const h = {
    epoch: 1, token: "fixture", deleteDenied: false, purgeDenied: false, auth: new AbortController(),
    current: null, listVersion: 0, endTarget: null, history: [{ profile: "default", id: "saved" }],
    records: new Map([["old", { messagesNativeId: "saved" }]]), endedHistory: new Set(), sessionFolders: new Map(),
    $: id => nodes[id] ??= { addEventListener(type, fn) { this[type] = fn; }, focus() {}, showModal() {}, close() {} },
    displayTitle: () => "saved", drawer() {}, record: () => ({}), sessionFolderKey: s => s.id,
    showNotice() {}, updateControls() {}, renderSessions() {}, report() {}, ApiError: Error, forgetRecent() {},
    api: { async request(path, options) {
      calls.push({ path, ...options });
      if (calls.length === 1) throw new Error("unknown outcome");
    } },
  };
  vm.createContext(h);
  vm.runInContext(source.slice(source.indexOf("function requestArchive("), source.indexOf("function requestDeleteFolder(")), h);
  vm.runInContext(source.slice(source.indexOf('$("cancel-end").addEventListener'), source.indexOf('$("attach").addEventListener')), h);
  const confirm = () => nodes["end-form"].submit({ preventDefault() {} });
  h.requestArchive(h.history[0], true, true);
  assert.equal(nodes["confirm-end"].textContent, "Delete permanently");
  nodes["cancel-end"].click(); await confirm();
  assert.equal(calls.length, 0);
  h.requestArchive(h.history[0], true, true); await confirm();
  assert.equal(calls.length, 1);
  assert.equal(h.history.length, 1);
  assert.equal(h.records.size, 1);
  h.requestArchive(h.history[0], true, true); await confirm();
  assert.equal(calls[1].path, "/v1/history/saved/permanent?profile=default");
  assert.equal(calls[1].method, "DELETE");
  assert.equal(calls[1].nativeSessionId, "saved");
  assert.equal(h.history.length, 0);
  assert.equal(h.records.size, 0);
});

test("unchanged live-session polls do not scan history", async () => {
  const { h } = harness(() => ({ sessions: [{ id: "runtime", profile: "old" }] }));
  h.sessions = [{ id: "runtime", profile: "old" }];
  h.token = "fixture"; h.records = new Map(); h.sessionPoll = null;
  h.clearTimeout = () => {};
  h.setTimeout = callback => { h.poll = callback; return 1; };
  vm.runInContext(source.slice(source.indexOf("function scheduleSessionPoll("), source.indexOf("async function refreshProjects(")), h);
  h.scheduleSessionPoll(); await h.poll();
  assert.deepEqual(h.calls, ["/v1/sessions"]);
});

test("history failure retains vanished live rows and cached history until retry succeeds", async () => {
  let fail = true;
  const { h } = harness(() => {
    if (fail) throw new Error("temporary history failure");
    return { sessions: [{ id: "native", profile: "old" }] };
  });
  h.sessions = [{ id: "runtime", nativeSessionId: "native", profile: "old" }];
  h.history = [{ id: "cached", profile: "old" }];
  await h.refreshSessions({ sessionSnapshot: [] });
  assert.equal(h.sessions[0].id, "runtime");
  assert.equal(h.history[0].id, "cached");
  fail = false;
  await h.refreshSessions({ sessionSnapshot: [] });
  assert.equal(h.sessions.length, 0);
  assert.equal(h.history[0].id, "native");
});

test("refresh preserves other profiles' cached conversations", async () => {
  const { h } = harness(() => ({ sessions: [{ id: "new-old", profile: "old" }] }));
  h.history = [{ id: "stale-old", profile: "old" }, { id: "cached-new", profile: "new" }];
  await h.refreshSessions({ sessionSnapshot: [] });
  assert.deepEqual(Array.from(h.history, session => session.id), ["cached-new", "new-old"]);
});

test("stale history reconciliation cannot replace a newer selection", async () => {
  let finish;
  const { h } = harness(() => new Promise(resolve => { finish = () => resolve({ sessions: [{ id: "late", profile: "old" }] }); }));
  h.sessions = [{ id: "runtime", profile: "old" }];
  const pending = h.refreshSessions({ sessionSnapshot: [] });
  while (!finish) await Promise.resolve();
  h.listVersion++; finish(); await pending;
  assert.equal(h.sessions[0].id, "runtime");
  assert.equal(h.history.length, 0);
});

test("explicit refresh reads profiles then roots, preserves filter/draft, replaces options and loads history", async () => {
  const { h, filter } = harness(catalog);
  const current = h.current, draft = current.record.draft;
  await h.refreshSessions({ refreshProjects: true });
  assert.deepEqual(h.calls.slice(0, 3), ["/v1/profiles", "/v1/folders", "/v1/sessions"]);
  assert.deepEqual(h.catalog, catalog("/v1/profiles"));
  assert.equal(filter.value, "old");
  assert.deepEqual(filter.children.map((option) => option.value), ["", "old", "new"]);
  assert.equal(h.profileRoots.get("new"), "/workspace/new");
  assert.equal(h.profileRoots.has("old"), false);
  assert.equal(h.profileRoots.has("bad"), false);
  assert.equal(h.current, current);
  assert.equal(h.current.record.draft, draft);
  assert.equal(draft.text, "unsent");
  assert.deepEqual(draft.images, ["image"]);
  await h.refreshSessions({ refreshProjects: true });
  assert.equal(filter.children.length, 3, "repeated refresh must not append duplicates");
  filter.value = "removed";
  h.calls.length = 0;
  await h.refreshSessions({ refreshProjects: true });
  assert.equal(filter.value, "");
  assert.ok(h.calls.includes("/v1/sync?profile=new"));
  assert.ok(h.folders > 0);
});

test("initial catalog helper works with no prior profiles; ordinary session refresh never reads projects", async () => {
  const { h, filter } = harness(catalog);
  h.profiles = []; h.profileRoots.clear(); filter.value = "";
  await h.refreshProjects(() => true);
  assert.equal(h.profiles.length, 2);
  h.calls.length = 0;
  await h.refreshSessions();
  assert.equal(h.calls[0], "/v1/sessions");
  assert.ok(!h.calls.includes("/v1/profiles") && !h.calls.includes("/v1/folders"));
});

test("profile denial and root failure retain prior data and still refresh sessions without rejecting", async () => {
  for (const failedPath of ["/v1/profiles", "/v1/folders"]) {
    const { h, filter } = harness((path) => {
      if (path === failedPath) throw Object.assign(new Error("unavailable"), { status: 403 });
      return catalog(path);
    });
    await h.refreshSessions({ refreshProjects: true });
    assert.equal(h.profiles[0], "old");
    assert.equal(h.profiles.length, 1);
    assert.equal(h.profileRoots.get("old"), "/old");
    assert.equal(filter.value, "old");
    assert.equal(h.notices.length, 1);
    assert.equal(h.errors.length, 0);
    assert.equal(h.sessions[0].id, "live");
  }
});

test("401 uses existing auth handling and stops the list refresh", async () => {
  const { h } = harness(() => { throw Object.assign(new Error("rejected"), { status: 401 }); });
  await h.refreshSessions({ refreshProjects: true });
  assert.equal(h.errors[0].status, 401);
  assert.deepEqual(h.calls, ["/v1/profiles"]);
});

test("login catalog 401 logs out before persisting credentials or marking the UI connected", async () => {
  for (const failedPath of ["/v1/profiles", "/v1/folders"]) {
    const { h, filter } = harness((path) => {
      if (path === failedPath) throw Object.assign(new Error("rejected"), { status: 401 });
      return catalog(path);
    });
    let saves = 0, connected = 0, closed = 0, logouts = 0;
    h.preferenceStorage = {};
    h.isRememberableToken = () => true;
    h.setLoginBusy = () => {};
    h.saveRememberedToken = () => saves++;
    h.clearRememberedToken = () => {};
    h.setNetwork = () => connected++;
    h.logout = () => { logouts++; h.epoch++; h.token = ""; };
    h.report = (error) => { if (error.status === 401) h.logout(); };
    filter.close = () => closed++;
    vm.runInContext(source.slice(source.indexOf("async function connectWithToken("), source.indexOf('$("login-form").addEventListener')), h);
    await h.connectWithToken("rejected-token", { remember: true });
    assert.equal(logouts, 1);
    assert.equal(saves, 0);
    assert.equal(connected, 0);
    assert.equal(closed, 0);
    assert.equal(h.token, "");
  }
});

test("epoch/listVersion changes discard late project success and failure at either read", async () => {
  for (const guard of ["epoch", "listVersion"]) {
    for (const delayedPath of ["/v1/profiles", "/v1/folders"]) {
      for (const fail of [false, true]) {
        let release;
        const { h, filter } = harness((path) => path === delayedPath
          ? new Promise((resolve, reject) => { release = () => fail ? reject(new Error("late")) : resolve(catalog(path)); })
          : catalog(path));
        const pending = h.refreshSessions({ refreshProjects: true });
        while (!release) await Promise.resolve();
        h[guard]++; release(); await pending;
        assert.equal(h.profiles.length, 1);
        assert.equal(h.profileRoots.get("old"), "/old");
        assert.equal(filter.value, "old");
        assert.equal(h.notices.length, 0);
        assert.ok(!h.calls.includes("/v1/sessions"));
      }
    }
  }
});

test("app wiring uses helper on login and explicit Refresh, never the 1.5s poll", () => {
  const login = source.slice(source.indexOf("async function connectWithToken("), source.indexOf('$("login-form").addEventListener'));
  assert.match(login, /await refreshProjects\(/);
  const click = source.slice(source.indexOf('$("refresh-sessions").addEventListener'), source.indexOf('$("profile-filter").addEventListener'));
  assert.match(click, /refreshSessions\(\{ refreshProjects: true \}\)/);
  const poll = source.slice(source.indexOf("function scheduleSessionPoll("), source.indexOf("async function refreshProjects("));
  assert.doesNotMatch(poll, /api\.request\("\/v1\/(profiles|folders)"/);
});
