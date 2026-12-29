import test from "node:test";
import assert from "node:assert/strict";
import {
  compareArchivedSessions, recentIdentity, resolveRecentEntries, initSidebarResize, initSessionDragDrop, sessionActivitySymbol,
  sessionFolderKey, normalizeFolder, readSessionFolders, saveSessionFolders,
  readPinnedFolders, savePinnedFolders, pinnedFoldersForProfile, folderOpenKey, isFolderOpen,
  partitionFolderEntries, partitionProjectEntries,
} from "./sidebar.mjs";

test("session icons distinguish every activity and retain history and unknown fallbacks", () => {
  const expected = {
    starting: "◷", running: "▶", waiting_reply: "?", waiting_action: "!",
    finished: "✓", idle: "○", stopping: "■", exited: "×", history: "/",
  };
  for (const [activity, symbol] of Object.entries(expected)) {
    assert.equal(sessionActivitySymbol(activity), symbol);
  }
  assert.equal(new Set(Object.values(expected)).size, Object.keys(expected).length);
  assert.equal(sessionActivitySymbol("unknown"), ">");
  assert.equal(sessionActivitySymbol(undefined), ">");
});

test("session icons follow transitions into and out of waiting states", () => {
  assert.deepEqual(
    ["starting", "running", "waiting_action", "running", "waiting_reply", "idle", "exited"].map(sessionActivitySymbol),
    ["◷", "▶", "!", "▶", "?", "○", "×"],
  );
});

test("archives sort newest creation first, regardless of title, modification time or profile", () => {
  const oldest = { id: "old", name: "A session", profile: "work", createdAt: "2026-01-01T00:00:00.000Z", modifiedAt: "2026-05-01T00:00:00.000Z" };
  const middle = { id: "middle", name: "Z session", profile: "personal", createdAt: "2026-02-01T00:00:00.000Z", modifiedAt: "2026-04-01T00:00:00.000Z" };
  const newest = { id: "new", name: "M session", profile: "work", createdAt: "2026-03-01T00:00:00.000Z", modifiedAt: "2026-03-01T00:00:00.000Z" };
  assert.deepEqual([middle, oldest, newest].sort(compareArchivedSessions).map((session) => session.id), ["new", "middle", "old"]);
  oldest.name = "ZZ renamed";
  oldest.modifiedAt = "2026-06-01T00:00:00.000Z";
  assert.deepEqual([oldest, newest, middle].sort(compareArchivedSessions).map((session) => session.id), ["new", "middle", "old"]);
});

test("archive sorting supports older servers and keeps equal creation dates stable", () => {
  const first = { name: "Z", createdAt: "2026-02-01T00:00:00.000Z", modifiedAt: "2026-03-01T00:00:00.000Z" };
  const second = { name: "A", createdAt: first.createdAt, modifiedAt: "2026-04-01T00:00:00.000Z" };
  const legacy = { modifiedAt: "2026-01-01T00:00:00.000Z" };
  const unknown = { name: "Unknown date" };
  assert.deepEqual([unknown, legacy, first, second].sort(compareArchivedSessions), [first, second, legacy, unknown]);
});

test("Recents retain only identifiers, even for legacy entries with a prompt-derived title", () => {
  const identity = { id: "runtime", nativeSessionId: "native", profile: "default" };
  assert.deepEqual(recentIdentity({ ...identity, title: "private prompt", name: "private session", messages: ["private"] }), identity);
  assert.deepEqual(recentIdentity({ id: "old", profile: {}, nativeSessionId: [] }), { id: "old" });
  assert.equal(recentIdentity(null), null);
  assert.equal(recentIdentity({ id: {} }), null);
});

test("recents prefer live sessions and keep resumeable history", () => {
  const live = { id: "runtime-1", nativeSessionId: "native-1", profile: "default", name: "Live" };
  const past = { id: "native-2", profile: "default", name: "Past", archived: false };
  const recent = [{ id: "runtime-1" }, { id: "native-2" }, { id: "missing" }];
  const resolved = resolveRecentEntries(recent, {
    sessions: [live],
    history: [past],
    isArchived: (session) => Boolean(session.archived),
  });
  assert.deepEqual(resolved.map((entry) => [entry.session.id, entry.historical]), [["runtime-1", false], ["native-2", true]]);
});

test("recents follow native identity when a finished runtime is reaped or reopened", () => {
  const recent = [{ id: "old-runtime", nativeSessionId: "native", profile: "work" }];
  const saved = { id: "native", profile: "work" };
  const historical = resolveRecentEntries(recent, { history: [saved] });
  assert.deepEqual(historical, [{ session: saved, historical: true }]);
  const reopened = { id: "new-runtime", nativeSessionId: "native", profile: "work" };
  assert.deepEqual(resolveRecentEntries(recent, { sessions: [reopened], history: [saved] }), [{ session: reopened, historical: false }]);
  assert.deepEqual(resolveRecentEntries(recent, { history: [{ ...saved, profile: "other" }] }), []);
  assert.deepEqual(resolveRecentEntries(recent, { sessions: [reopened], filter: "other" }), []);
  assert.deepEqual(resolveRecentEntries(recent, { history: [saved], isArchived: () => true }), []);
});

test("recents omit archived conversations even when history still lists them", () => {
  const active = { id: "native-open", profile: "default", name: "Open", archived: false };
  const archived = { id: "native-archived", profile: "work", name: "Archived", archived: true };
  const ended = { id: "native-ended", profile: "default", name: "Ended", archived: false };
  const recent = [{ id: "native-archived" }, { id: "native-ended" }, { id: "native-open" }];
  const endedHistory = new Set(["default:native-ended"]);
  const resolved = resolveRecentEntries(recent, {
    sessions: [],
    history: [active, archived, ended],
    isArchived: (session) => session.archived || endedHistory.has(`${session.profile}:${session.id}`),
  });
  assert.deepEqual(resolved.map((entry) => entry.session.id), ["native-open"]);
});

test("recents hide history that is already running and honor profile filter and limit", () => {
  const live = { id: "runtime-a", nativeSessionId: "native-a", profile: "work", status: "running" };
  const work = { id: "native-b", profile: "work", archived: false };
  const personal = { id: "native-c", profile: "personal", archived: false };
  const recent = [{ id: "native-a" }, { id: "native-b" }, { id: "native-c" }, { id: "native-b" }];
  const resolved = resolveRecentEntries(recent, {
    sessions: [live],
    history: [
      { id: "native-a", profile: "work", archived: false },
      work,
      personal,
    ],
    filter: "work",
    activeNative: new Set(["work:native-a"]),
    isArchived: (session) => Boolean(session.archived),
    limit: 1,
  });
  assert.deepEqual(resolved.map((entry) => [entry.session.id, entry.historical]), [["native-b", true]]);
});

test("folder keys follow native identity across runtime restarts and history", () => {
  const live = { profile: "work", id: "runtime-one", nativeSessionId: "native-one" };
  const key = sessionFolderKey(live);
  assert.equal(key, JSON.stringify(["work", "native-one"]));
  assert.equal(sessionFolderKey({ ...live, id: "runtime-two" }), key);
  assert.equal(sessionFolderKey({ profile: "work", id: "native-one", nativeSessionId: "ignored" }, true), key);
  assert.notEqual(sessionFolderKey({ ...live, nativeSessionId: "native-two" }), key);
});

test("folder keys separate profiles, runtime fallbacks, and delimiter-like identities", () => {
  const keys = [];
  for (const profile of ["work", "personal"]) {
    const runtime = { profile, id: "same" };
    const native = { ...runtime, nativeSessionId: "same" };
    const runtimeKey = sessionFolderKey(runtime);
    const nativeKey = sessionFolderKey(native);
    assert.equal(runtimeKey, JSON.stringify([profile, "runtime:same"]));
    assert.equal(sessionFolderKey({ ...runtime, nativeSessionId: "" }), runtimeKey);
    assert.equal(sessionFolderKey(runtime, true), nativeKey);
    assert.notEqual(sessionFolderKey({ ...runtime, id: "other" }), runtimeKey);
    keys.push(runtimeKey, nativeKey);
  }
  assert.equal(new Set(keys).size, keys.length);
  assert.notEqual(
    sessionFolderKey({ profile: "a:b", nativeSessionId: "c" }),
    sessionFolderKey({ profile: "a", nativeSessionId: "b:c" }),
  );
  const escaped = { profile: 'work/"team"', nativeSessionId: 'id\\with,delimiters' };
  assert.deepEqual(JSON.parse(sessionFolderKey(escaped)), [escaped.profile, escaped.nativeSessionId]);
});

test("folder normalization trims nested levels, drops empty levels, and is idempotent", () => {
  for (const [input, expected] of [
    [" / Projects // Client A / Design / ", "Projects/Client A/Design"],
    ["\tWork /\n Notes\t/", "Work/Notes"],
    ["", ""], [" / // \t ", ""],
    [" .hidden / release..notes / 日本語 ", ".hidden/release..notes/日本語"],
    [Array(12).fill("level").join("/"), Array(12).fill("level").join("/")],
    [` ${"x".repeat(80)} `, "x".repeat(80)],
  ]) {
    assert.equal(normalizeFolder(input), expected);
    assert.equal(normalizeFolder(expected), expected);
  }
});

test("folder normalization rejects traversal, excessive depth, and oversized names", () => {
  for (const input of [
    ".", "..", "Work/./Notes", "Work/ ../Notes", "../Work", "Work/..",
    Array(13).fill("level").join("/"), `Work/${"x".repeat(81)}`,
  ]) {
    assert.throws(() => normalizeFolder(input), /Use up to 12 folder levels/, input);
  }
});

const folderStorageKey = "agentbox.pi.session-folders.v1";

function folderStorage(initial = null) {
  const values = new Map(initial === null ? [] : [[folderStorageKey, initial]]);
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => { values.delete(key); },
  };
}

test("folder storage roundtrips profile-scoped identities and replaces saved assignments", () => {
  const storage = folderStorage();
  assert.deepEqual(readSessionFolders(storage), new Map());
  const folders = new Map([
    [sessionFolderKey({ profile: "work", id: "one", nativeSessionId: "shared" }), "Projects/Client A"],
    [sessionFolderKey({ profile: "personal", id: "shared" }, true), "Personal/Notes"],
    [sessionFolderKey({ profile: "work", id: "one" }), ""],
  ]);
  assert.equal(saveSessionFolders(storage, folders), true);
  assert.deepEqual([...storage.values.keys()], [folderStorageKey]);
  assert.deepEqual(JSON.parse(storage.values.get(folderStorageKey)), [...folders]);
  const restored = readSessionFolders(storage);
  assert.deepEqual(restored, folders);
  assert.notEqual(restored, folders);
  assert.equal(saveSessionFolders(storage, new Map()), true);
  assert.equal(storage.values.get(folderStorageKey), "[]");
  assert.deepEqual(readSessionFolders(storage), new Map());
});

test("folder storage filters malformed entries and normalizes nested assignments", () => {
  const storage = folderStorage(JSON.stringify([
    ["valid", " / Projects // Notes / "], ["root", " / "],
    null, 42, "bad", {}, [], ["missing"], ["extra", "folder", "value"],
    [7, "folder"], ["null", null], ["object", {}], ["number", 5],
    ["duplicate", "Old"], ["duplicate", " New / Child "],
  ]));
  assert.deepEqual(readSessionFolders(storage), new Map([
    ["valid", "Projects/Notes"], ["root", ""], ["duplicate", "New/Child"],
  ]));
});

test("folder storage safely discards corrupt JSON, invalid containers, and invalid paths", () => {
  for (const raw of [
    "{broken", "null", "{}", '"text"', "42", "true", "",
    ...["Work/../Notes", Array(13).fill("level").join("/"), "x".repeat(81)]
      .map((path) => JSON.stringify([["valid", "Work"], ["invalid", path]])),
  ]) {
    assert.deepEqual(readSessionFolders(folderStorage(raw)), new Map(), raw);
  }
});

test("folder storage tolerates unavailable APIs and read or write failures", () => {
  const folders = new Map([["key", "Work/Notes"]]);
  for (const storage of [undefined, null, {}, {
    getItem() { throw new Error("Storage access denied"); },
    setItem() { throw new Error("Storage quota exceeded"); },
  }]) {
    assert.deepEqual(readSessionFolders(storage), new Map());
    assert.equal(saveSessionFolders(storage, folders), false);
  }
  assert.deepEqual(folders, new Map([["key", "Work/Notes"]]));
});

function setup(viewport = 1200) {
  const win = new EventTarget();
  win.innerWidth = viewport;
  const mobile = new EventTarget();
  mobile.matches = viewport <= 720;
  win.matchMedia = () => mobile;
  const classes = new Set();
  const properties = new Map();
  const workspace = { classList: { toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name), add: (name) => classes.add(name), remove: (name) => classes.delete(name) }, style: { setProperty: (name, value) => properties.set(name, value) } };
  const sidebar = { getBoundingClientRect: () => ({ width: Math.min(Math.max(64, parseFloat(properties.get("--sidebar-width")) || (win.innerWidth >= 1500 ? 285 : win.innerWidth <= 1000 ? 225 : 260)), Math.min(480, win.innerWidth - 420)) }) };
  const separator = new EventTarget();
  const attrs = new Map();
  const captured = new Set();
  separator.setAttribute = (name, value) => attrs.set(name, value);
  separator.focus = () => {};
  separator.setPointerCapture = (id) => captured.add(id);
  separator.hasPointerCapture = (id) => captured.has(id);
  separator.releasePointerCapture = (id) => captured.delete(id);
  initSidebarResize({ defaultView: win, getElementById: (id) => ({ workspace, sidebar, "sidebar-resizer": separator })[id] });
  function fire(type, values = {}, target = separator) {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, values);
    target.dispatchEvent(event);
    return event;
  }
  function resize(width) {
    win.innerWidth = width;
    mobile.matches = width <= 720;
    fire("resize", {}, win);
  }
  return { win, separator, attrs, classes, captured, properties, fire, resize };
}

test("keyboard resizing exposes pixel values and clamps to viewport bounds", () => {
  const { attrs, fire, resize } = setup();
  assert.equal(attrs.get("aria-valuenow"), "260");
  assert.equal(fire("keydown", { key: "ArrowRight" }).defaultPrevented, true);
  assert.equal(attrs.get("aria-valuenow"), "270");
  fire("keydown", { key: "ArrowLeft", shiftKey: true });
  assert.equal(attrs.get("aria-valuenow"), "230");
  fire("keydown", { key: "Home" });
  fire("keydown", { key: "ArrowLeft" });
  assert.equal(attrs.get("aria-valuenow"), "64");
  assert.equal(attrs.get("aria-valuetext"), "Collapsed conversation rail");
  fire("keydown", { key: "ArrowRight" });
  assert.equal(attrs.get("aria-valuenow"), "220");
  fire("keydown", { key: "End" });
  assert.equal(attrs.get("aria-valuetext"), "480 pixels");
  resize(721);
  assert.equal(attrs.get("aria-valuemax"), "301");
  assert.equal(attrs.get("aria-valuenow"), "301");
  resize(1200);
  assert.equal(attrs.get("aria-valuenow"), "480");
  assert.equal(fire("keydown", { key: "Tab" }).defaultPrevented, false);
  assert.equal(fire("keydown", { key: "Home", ctrlKey: true }).defaultPrevented, false);
});

test("pointer capture resizes by delta, ignores other pointers, and cleans up", () => {
  const { fire, attrs, classes, captured, win } = setup();
  for (const ending of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) {
    fire("pointerdown", { button: 0, isPrimary: true, pointerId: 1, clientX: 260 });
    assert.equal(captured.has(1), true);
    assert.equal(classes.has("sidebar-resizing"), true);
    fire("pointermove", { pointerId: 2, clientX: 900 });
    assert.notEqual(attrs.get("aria-valuenow"), "480");
    fire("pointermove", { pointerId: 1, clientX: 900 });
    assert.equal(attrs.get("aria-valuenow"), "480");
    fire("pointermove", { pointerId: 1, clientX: -900 });
    assert.equal(attrs.get("aria-valuenow"), "64");
    assert.equal(classes.has("sidebar-collapsed"), true);
    fire(ending, { pointerId: 1 }, ending === "blur" ? win : undefined);
    assert.equal(captured.size, 0);
    assert.equal(classes.has("sidebar-resizing"), false);
    fire("keydown", { key: "ArrowRight" });
    assert.equal(classes.has("sidebar-collapsed"), false);
  }
});

test("mobile disables resizing and cancels drag without changing desktop preference", () => {
  const { separator, properties, captured, fire, resize, attrs } = setup();
  fire("keydown", { key: "End" });
  fire("pointerdown", { button: 0, isPrimary: true, pointerId: 1, clientX: 480 });
  resize(720);
  assert.equal(separator.hidden, true);
  assert.equal(captured.size, 0);
  fire("keydown", { key: "Home" });
  fire("pointerdown", { button: 0, isPrimary: true, pointerId: 1, clientX: 280 });
  fire("pointermove", { pointerId: 1, clientX: 900 });
  assert.equal(captured.size, 0);
  assert.equal(properties.get("--sidebar-width"), "480px");
  resize(1200);
  assert.equal(separator.hidden, false);
  assert.equal(attrs.get("aria-valuenow"), "480");
  assert.equal(setup(390).separator.hidden, true);
});

test("untouched defaults follow breakpoints and non-primary buttons do not drag", () => {
  const { attrs, resize, fire, captured, properties } = setup(900);
  assert.equal(attrs.get("aria-valuenow"), "225");
  resize(1600);
  assert.equal(attrs.get("aria-valuenow"), "285");
  assert.equal(properties.size, 0);
  for (const values of [{ button: 2, isPrimary: true }, { button: 0, isPrimary: false }]) {
    fire("pointerdown", { ...values, pointerId: 1, clientX: 285 });
    assert.equal(captured.size, 0);
  }
});

function dragSetup() {
  class Element extends EventTarget {
    constructor(parent, dataset = {}, sessionItem = false) {
      super();
      this.parent = parent;
      this.dataset = dataset;
      this.sessionItem = sessionItem;
      this.draggable = sessionItem;
      this.classes = new Set();
      this.classList = { add: (name) => this.classes.add(name), remove: (name) => this.classes.delete(name) };
    }
    contains(node) {
      for (; node; node = node.parent) if (node === this) return true;
      return false;
    }
    closest(selector) {
      for (let node = this; node; node = node.parent) {
        if (selector === ".session-item" ? node.sessionItem : Object.hasOwn(node.dataset, "folderPath")) return node;
      }
      return null;
    }
  }
  const outside = new Element(null, { folderPath: "Outside" });
  const root = new Element(outside);
  root.ownerDocument = new EventTarget();
  const button = new Element(root, { sessionKey: "test-key" }, true);
  const icon = new Element(button);
  const folder = new Element(root, { folderPath: "Work" });
  const nested = new Element(folder, { folderPath: "Work/Notes" });
  const label = new Element(nested);
  const ungrouped = new Element(root, { folderPath: "" });
  const source = { session: { id: "test-id" }, historical: true };
  const moves = [];
  let allowed = true;
  let ends = 0;
  const controller = initSessionDragDrop(root, {
    getSource: (key) => key === "test-key" ? source : undefined,
    canMove: (candidate) => { assert.equal(candidate, source); return allowed; },
    move: (...args) => {
      assert.equal(controller.isDragging(), false);
      for (const target of [folder, nested, ungrouped]) assert.equal(target.classes.has("drag-over"), false);
      moves.push(args);
    },
    onEnd: () => { assert.equal(controller.isDragging(), false); ends++; },
  });
  const payload = new Map();
  const transfer = { setData: (type, value) => payload.set(type, value) };
  function fire(type, target = icon, values = {}, dispatcher = root) {
    const event = new Event(type, { cancelable: true });
    Object.defineProperty(event, "target", { value: target });
    Object.assign(event, { dataTransfer: transfer, ...values });
    dispatcher.dispatchEvent(event);
    return event;
  }
  return { root, outside, button, icon, folder, nested, label, ungrouped, source, moves, controller, transfer, payload, fire,
    setAllowed: (value) => { allowed = value; }, ends: () => ends };
}

test("session drag moves to the closest nested folder, clears before move, and ends once", () => {
  const s = dragSetup();
  s.fire("dragstart");
  assert.equal(s.controller.isDragging(), true);
  assert.equal(s.transfer.effectAllowed, "move");
  assert.deepEqual([...s.payload], [["application/x-agentbox-session", "session"], ["text/plain", "session"]]);
  assert.equal(s.fire("dragover", s.folder).defaultPrevented, true);
  assert.equal(s.folder.classes.has("drag-over"), true);
  assert.equal(s.fire("dragover", s.label).defaultPrevented, true);
  assert.equal(s.transfer.dropEffect, "move");
  assert.equal(s.folder.classes.has("drag-over"), false);
  assert.equal(s.nested.classes.has("drag-over"), true);
  assert.equal(s.fire("drop", s.label).defaultPrevented, true);
  s.fire("drop", s.label);
  s.fire("dragend");
  assert.deepEqual(s.moves, [[s.source, { folder: "Work/Notes", profile: undefined }]]);
  assert.equal(s.ends(), 1);
});


test("folder open keys share one main tree and fall back to legacy live/past", () => {
  assert.equal(folderOpenKey("main", "Work/Agentbox"), "main:/Work/Agentbox");
  assert.equal(folderOpenKey("main", "", "default"), "main:default:");
  assert.equal(folderOpenKey("main", "Work", "default"), "main:default:/Work");
  assert.equal(folderOpenKey("main", ""), "main:");
  const map = new Map([["live:/Work", false]]);
  assert.equal(isFolderOpen(map, "main", "Work"), false);
  map.set("main:/Work", true);
  assert.equal(isFolderOpen(map, "main", "Work"), true);
  assert.equal(isFolderOpen(new Map(), "main", "Inbox"), true);
  assert.equal(isFolderOpen(new Map([["past:", false]]), "main", ""), false);
  // Profile-scoped keys fall back to flat pre-project keys.
  assert.equal(isFolderOpen(new Map([["main:/Work", false]]), "main", "Work", "default"), false);
  assert.equal(isFolderOpen(new Map([["main:default:/Work", true], ["main:/Work", false]]), "main", "Work", "default"), true);
});

test("partitionProjectEntries keeps configured profile order", () => {
  const entries = [
    { session: { id: "1", profile: "agentbox" }, historical: false },
    { session: { id: "2", profile: "default" }, historical: true },
    { session: { id: "3", profile: "agentbox" }, historical: true },
    { session: { id: "4", profile: "extra" }, historical: false },
  ];
  const byProfile = partitionProjectEntries(entries, ["default", "agentbox"]);
  assert.deepEqual([...byProfile.keys()], ["default", "agentbox", "extra"]);
  assert.equal(byProfile.get("default").length, 1);
  assert.equal(byProfile.get("agentbox").length, 2);
  assert.equal(byProfile.get("extra")[0].session.id, "4");
});

test("partitionFolderEntries merges live and history into one Ungrouped/folder set", () => {
  const live = { id: "runtime-1", profile: "default", nativeSessionId: "native-live", name: "Live" };
  const past = { id: "native-past", profile: "default", name: "Past" };
  const other = { id: "native-other", profile: "default", name: "Other" };
  const folders = new Map([
    [sessionFolderKey(live), "Work/Agentbox"],
    [sessionFolderKey(past, true), "Work/Agentbox"],
  ]);
  const entries = [
    { session: live, historical: false },
    { session: past, historical: true },
    { session: other, historical: true },
  ];
  const partitioned = partitionFolderEntries(
    entries,
    ({ session, historical }) => folders.get(sessionFolderKey(session, historical)) || "",
    ["Inbox/Empty"],
  );
  assert.deepEqual([...partitioned.folders.keys()], ["Inbox/Empty", "Work/Agentbox"]);
  assert.equal(partitioned.folders.get("Work/Agentbox").length, 2);
  assert.deepEqual(partitioned.folders.get("Inbox/Empty"), []);
  assert.equal(partitioned.ungrouped.length, 1);
  assert.equal(partitioned.ungrouped[0].session, other);
  // One merged tree means a single Ungrouped bucket, not one per lifecycle section.
  assert.equal(partitioned.ungrouped.filter((entry) => !entry.historical).length + partitioned.ungrouped.filter((entry) => entry.historical).length, 1);
});

test("session drag supports empty Ungrouped folder paths", () => {
  const s = dragSetup();
  s.fire("dragstart");
  s.fire("dragover", s.ungrouped);
  s.fire("drop", s.ungrouped);
  assert.deepEqual(s.moves, [[s.source, { folder: "", profile: undefined }]]);
});

test("external transfer payloads and targets outside the root cannot authorize moves", () => {
  const s = dragSetup();
  s.payload.set("application/x-agentbox-session", "session");
  s.payload.set("text/plain", "test-key");
  assert.equal(s.fire("dragover", s.folder).defaultPrevented, false);
  assert.equal(s.fire("drop", s.folder).defaultPrevented, false);
  assert.equal(s.ends(), 0);
  s.fire("dragstart", s.outside);
  assert.equal(s.controller.isDragging(), false);
  s.fire("dragstart");
  for (const target of [s.root, s.outside]) {
    assert.equal(s.fire("dragover", target).defaultPrevented, false);
  }
  s.fire("drop", s.root);
  assert.equal(s.controller.isDragging(), false);
  assert.deepEqual(s.moves, []);
  assert.equal(s.ends(), 1);
});

test("read-only, non-draggable, and missing sessions cannot start a drag", () => {
  for (const mode of ["read-only", "non-draggable", "missing"]) {
    const s = dragSetup();
    if (mode === "read-only") s.setAllowed(false);
    if (mode === "non-draggable") s.button.draggable = false;
    if (mode === "missing") s.button.dataset.sessionKey = "unknown";
    assert.equal(s.fire("dragstart").defaultPrevented, true);
    assert.equal(s.controller.isDragging(), false);
    assert.equal(s.fire("dragover", s.folder).defaultPrevented, false);
    s.fire("drop", s.folder);
    assert.deepEqual(s.moves, []);
    assert.equal(s.ends(), 0);
  }
});

test("permission is checked again at dragover and drop", () => {
  for (const overAfterRevocation of [true, false]) {
    const s = dragSetup();
    s.fire("dragstart");
    s.fire("dragover", s.folder);
    s.setAllowed(false);
    if (overAfterRevocation) {
      assert.equal(s.fire("dragover", s.folder).defaultPrevented, false);
      assert.equal(s.folder.classes.has("drag-over"), false);
    }
    assert.equal(s.fire("drop", s.folder).defaultPrevented, false);
    assert.equal(s.folder.classes.has("drag-over"), false);
    assert.equal(s.controller.isDragging(), false);
    assert.deepEqual(s.moves, []);
    assert.equal(s.ends(), 1);
  }
});

test("dragleave keeps the highlight within a target and clears it on exit", () => {
  const s = dragSetup();
  s.fire("dragstart");
  s.fire("dragover", s.label);
  s.fire("dragleave", s.label, { relatedTarget: s.nested });
  assert.equal(s.nested.classes.has("drag-over"), true);
  s.fire("dragleave", s.label, { relatedTarget: s.folder });
  assert.equal(s.nested.classes.has("drag-over"), false);
  s.fire("dragover", s.label);
  s.fire("dragleave", s.nested, { relatedTarget: null });
  assert.equal(s.nested.classes.has("drag-over"), false);
  assert.equal(s.controller.isDragging(), true);
});

test("cancel, dragend, and document Escape clean up once and allow later drags", () => {
  for (const ending of ["cancel", "dragend", "Escape"]) {
    const s = dragSetup();
    s.fire("dragstart");
    s.fire("dragover", s.folder);
    s.fire("keydown", s.root, { key: "Enter" }, s.root.ownerDocument);
    assert.equal(s.controller.isDragging(), true);
    if (ending === "cancel") s.controller.cancel();
    else if (ending === "Escape") s.fire("keydown", s.root, { key: "Escape" }, s.root.ownerDocument);
    else s.fire("dragend");
    assert.equal(s.controller.isDragging(), false);
    assert.equal(s.folder.classes.has("drag-over"), false);
    s.controller.cancel();
    s.fire("drop", s.folder);
    s.fire("dragend");
    assert.deepEqual(s.moves, []);
    assert.equal(s.ends(), 1);
    s.fire("dragstart");
    s.fire("drop", s.folder);
    assert.deepEqual(s.moves, [[s.source, { folder: "Work", profile: undefined }]]);
    assert.equal(s.ends(), 2);
  }
});

const pinnedStorageKey = "agentbox.pi.pinned-folders.v1";

test("pinned folder storage normalizes, sorts, and clears empty sets", () => {
  const storage = folderStorage();
  assert.deepEqual(readPinnedFolders(storage), []);
  assert.equal(savePinnedFolders(storage, [" / Work // Nested / ", "Alpha", ""]), true);
  assert.equal(storage.values.get(pinnedStorageKey), JSON.stringify(["Alpha", "Work/Nested"]));
  assert.deepEqual(readPinnedFolders(storage), [
    { profile: null, folder: "Alpha" },
    { profile: null, folder: "Work/Nested" },
  ]);
  assert.equal(savePinnedFolders(storage, []), true);
  assert.equal(storage.values.has(pinnedStorageKey), false);
  assert.deepEqual(readPinnedFolders(storage), []);
});

test("pinned folders can be scoped to a project/profile", () => {
  const storage = folderStorage();
  assert.equal(savePinnedFolders(storage, [
    { profile: "default", folder: "Work" },
    { profile: "agentbox", folder: "UI" },
    "Shared",
    ["default", "Inbox"],
  ]), true);
  assert.equal(
    storage.values.get(pinnedStorageKey),
    JSON.stringify(["Shared", ["agentbox", "UI"], ["default", "Inbox"], ["default", "Work"]]),
  );
  const pins = readPinnedFolders(storage);
  assert.deepEqual([...pinnedFoldersForProfile(pins, "default")].sort(), ["Inbox", "Shared", "Work"]);
  assert.deepEqual([...pinnedFoldersForProfile(pins, "agentbox")].sort(), ["Shared", "UI"]);
  assert.deepEqual([...pinnedFoldersForProfile(pins, "other")].sort(), ["Shared"]);
});

test("pinned folder storage skips invalid names and survives corrupt JSON", () => {
  const storage = folderStorage();
  assert.equal(savePinnedFolders(storage, ["Work/../Nope"]), true);
  assert.equal(storage.values.has(pinnedStorageKey), false);
  assert.equal(savePinnedFolders(storage, ["Good", "Work/../Nope", " / Trimmed / "]), true);
  assert.equal(storage.values.get(pinnedStorageKey), JSON.stringify(["Good", "Trimmed"]));
  storage.setItem(pinnedStorageKey, "{not-json");
  assert.deepEqual(readPinnedFolders(storage), []);
  storage.setItem(pinnedStorageKey, JSON.stringify(["Good", 12, null, " / Trimmed / "]));
  assert.deepEqual(readPinnedFolders(storage), [
    { profile: null, folder: "Good" },
    { profile: null, folder: "Trimmed" },
  ]);
});

test("session drag allows historical cross-project drops and rejects live ones", () => {
  const s = dragSetup();
  s.source.session.profile = "default";
  s.source.historical = true;
  s.folder.dataset.projectProfile = "agentbox";
  s.fire("dragstart");
  assert.equal(s.fire("dragover", s.folder).defaultPrevented, true);
  assert.equal(s.folder.classes.has("drag-over"), true);
  s.fire("drop", s.folder);
  assert.deepEqual(s.moves, [[s.source, { folder: "Work", profile: "agentbox" }]]);
  assert.equal(s.ends(), 1);

  const live = dragSetup();
  live.source.session.profile = "default";
  live.source.historical = false;
  live.folder.dataset.projectProfile = "agentbox";
  live.fire("dragstart");
  assert.equal(live.fire("dragover", live.folder).defaultPrevented, false);
  assert.equal(live.folder.classes.has("drag-over"), false);
  assert.equal(live.fire("drop", live.folder).defaultPrevented, false);
  assert.deepEqual(live.moves, []);
  assert.equal(live.ends(), 1);

  live.folder.dataset.projectProfile = "default";
  live.fire("dragstart");
  assert.equal(live.fire("dragover", live.folder).defaultPrevented, true);
  live.fire("drop", live.folder);
  assert.deepEqual(live.moves, [[live.source, { folder: "Work", profile: "default" }]]);
});
