import test from "node:test";
import assert from "node:assert/strict";
import { readTabs, saveTabs, clearTabs, restartedTabs } from "./tab-storage.mjs";

const KEY = "agentbox.pi.open-tabs.v1";
const empty = () => ({ ids: [], selected: null });

function memoryStorage(initial) {
  const entries = new Map(initial === undefined ? [] : [[KEY, initial]]);
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
  };
}

test("only a running supervisor replacement with matching conversation can inherit a tab", () => {
  const prior = { id: "old", profile: "default", nativeSessionId: "native" };
  const restarted = { ...prior, id: "new", restoredFrom: "old", status: "running" };
  assert.equal(restartedTabs([restarted]).get("old"), "new");
  assert.equal(restartedTabs([restarted], [prior]).get("old"), "new");
  for (const change of [{ restoredFrom: undefined }, { status: "failed" }, { profile: "other" }, { nativeSessionId: "other" }]) {
    assert.equal(restartedTabs([{ ...restarted, ...change }], [prior]).size, 0);
  }
});

test("round trips IDs and selection under the versioned key", () => {
  const storage = memoryStorage();
  assert.deepEqual(readTabs(storage), empty());
  assert.equal(saveTabs(storage, ["one", "two"], "two"), true);
  assert.deepEqual([...storage.entries.keys()], [KEY]);
  assert.deepEqual(readTabs(storage), { ids: ["one", "two"], selected: "two" });
  assert.equal(saveTabs(storage, ["one"], null), true);
  assert.deepEqual(readTabs(storage), { ids: ["one"], selected: null });
});

test("corrupt JSON and invalid top-level schemas produce fresh empty defaults", () => {
  for (const raw of ["", "{", "undefined", "null", "false", "42", '"text"', "[]",
    "{}", '{"ids":"one","selected":null}', '{"ids":[]}',
    '{"ids":["one"],"selected":42}']) {
    assert.deepEqual(readTabs(memoryStorage(raw)), empty(), raw);
  }
  const storage = memoryStorage();
  const result = readTabs(storage);
  result.ids.push("local mutation");
  assert.deepEqual(readTabs(storage), empty());
});

test("reads and writes sanitize, deduplicate, and preserve first-seen order", () => {
  const boundary = "x".repeat(512);
  const ids = ["b", "", null, 42, {}, ["nested"], "a", "b", "x".repeat(513), boundary];
  const expected = { ids: ["b", "a", boundary], selected: boundary };
  const storage = memoryStorage(JSON.stringify({ ids, selected: boundary }));
  assert.deepEqual(readTabs(storage), expected);
  assert.equal(saveTabs(storage, ids, boundary), true);
  assert.deepEqual(JSON.parse(storage.getItem(KEY)), expected);
  assert.equal(ids.length, 10, "input is not mutated");
});

test("retains at most 100 unique valid IDs and clears selections outside that bound", () => {
  const ids = ["", ...Array.from({ length: 110 }, (_, i) => `tab-${i}`)];
  ids.splice(3, 0, "tab-0");
  const expected = { ids: Array.from({ length: 100 }, (_, i) => `tab-${i}`), selected: null };
  const storage = memoryStorage(JSON.stringify({ ids, selected: "tab-100" }));
  assert.deepEqual(readTabs(storage), expected);
  assert.equal(saveTabs(storage, ids, "tab-100"), true);
  assert.deepEqual(JSON.parse(storage.getItem(KEY)), expected);
  saveTabs(storage, ids, "tab-99");
  assert.equal(readTabs(storage).selected, "tab-99");
});

test("invalid ID collections and absent or invalid selections are sanitized", () => {
  const storage = memoryStorage();
  for (const ids of [null, undefined, "one", {}, 42]) {
    assert.equal(saveTabs(storage, ids, "one"), true);
    assert.deepEqual(readTabs(storage), empty());
  }
  for (const selected of [null, undefined, "missing", "", 42, {}, ["one"]]) {
    saveTabs(storage, ["one"], selected);
    assert.deepEqual(readTabs(storage), { ids: ["one"], selected: null });
  }
});

test("unavailable, blocked, and quota-exhausted storage never throws", () => {
  const blocked = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("quota"); },
    removeItem() { throw new Error("blocked"); },
  };
  const blockedAccess = Object.defineProperties({}, Object.fromEntries(
    ["getItem", "setItem", "removeItem"].map((name) => [name, {
      get() { throw new Error("blocked access"); },
    }]),
  ));
  for (const storage of [undefined, null, {}, blocked, blockedAccess]) {
    assert.deepEqual(readTabs(storage), empty());
    assert.equal(saveTabs(storage, ["one"], "one"), false);
    assert.equal(clearTabs(storage), false);
  }
});

test("clear removes only the tab key via removeItem", () => {
  const storage = memoryStorage();
  storage.setItem("unrelated", "keep");
  saveTabs(storage, ["one"], "one");
  assert.equal(clearTabs(storage), true);
  assert.equal(storage.entries.has(KEY), false);
  assert.equal(storage.getItem("unrelated"), "keep");
  assert.deepEqual(readTabs(storage), empty());
  assert.equal(clearTabs(storage), true);
});

test("never serializes extra content or authentication fields or ID objects", () => {
  const secret = "secret-auth-token";
  const content = "private conversation content";
  const object = {
    id: "one", token: secret, content,
    toJSON() { throw new Error("must not serialize arbitrary objects"); },
  };
  const ids = ["one", object];
  ids.token = secret;
  ids.content = content;
  const storage = memoryStorage();
  assert.equal(saveTabs(storage, ids, object), true);
  assert.equal(storage.getItem(KEY), '{"ids":["one"],"selected":null}');
  storage.setItem(KEY, JSON.stringify({ ids: ["one"], selected: "one", token: secret, content }));
  const tabs = readTabs(storage);
  assert.deepEqual(tabs, { ids: ["one"], selected: "one" });
  saveTabs(storage, tabs.ids, tabs.selected);
  assert.equal(storage.getItem(KEY), '{"ids":["one"],"selected":"one"}');
});
