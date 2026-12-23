import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createBrowserController, validateFrame, validateInput, mountBrowserPanel, FRAME_TTL, RENEW_INTERVAL } from "./browser-panel.mjs";

test("the custom resize handle is at the bottom-left and hidden in fullscreen and compact layouts", async () => {
  const css = await readFile(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(css, /\.browser-resize-handle\s*\{[^}]*left:\s*0;\s*bottom:\s*0;/);
  assert.match(css, /\.browser-viewport\.is-fullscreen \.browser-resize-handle\s*\{\s*display:\s*none;/);
  assert.match(css, /\.browser-resize-handle, \.browser-desktop-hint\s*\{\s*display:\s*none;/);
  assert.doesNotMatch(css, /\.browser-viewport[^{}]*\{[^}]*resize:\s*both/);
});

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function clock() {
  let time = 100_000, serial = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer(fn, delay) { const id = ++serial; timers.set(id, { at: time + delay, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    async tick(ms) {
      const end = time + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        time = next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
      }
      time = end; await flush();
    },
    get size() { return timers.size; },
  };
}
const binding = { version: 1, nativeSessionId: "native-old", browserSessionId: "browser-old" };
function frame(now = 100_000, frameId = "frame-1") {
  return { ...binding, frameId, createdAt: now, serverTime: now, width: 1280, height: 720, url: "https://example.test/start", mimeType: "image/jpeg", data: "/9j/AA==", refs: [{ ref: "@e1", role: "textbox", name: "Page name" }], control: { mode: "agent" } };
}
function fixture(options = {}) {
  const time = clock(), calls = [], changes = [];
  let mode = "agent", seq = 0;
  const request = async (path, opts) => {
    calls.push({ path, ...opts });
    if (options.handle) {
      const result = options.handle(path, opts, time);
      if (result !== undefined) return result;
    }
    if (opts.body) {
      const op = opts.body.operation;
      if (["acquire", "renew"].includes(op)) {
        mode = "human";
        return { ...binding, leaseId: "lease-old", serverTime: time.now(), expiresAt: time.now() + 30_000 };
      }
      if (op === "release") mode = "agent";
      return { ...binding, accepted: true };
    }
    if (path.endsWith("/frame")) return { ...frame(time.now(), `frame-${++seq}`), control: { mode } };
    return { ...binding, available: true, ready: true, ownership: "tab", capabilities: { liveView: true, takeover: true }, control: { mode }, permissions: { view: true, control: true }, ...options.status };
  };
  const controller = createBrowserController({ sessionId: "session/old", nativeSessionId: "native-old", request, onChange: (state) => changes.push(state), ...time });
  return { controller, time, calls, changes, request, start: async () => { controller.start(); await flush(); }, mutations: (op) => calls.filter((c) => c.body?.operation === op) };
}

test("explicit start, exact routes/native header, single-flight preview at <=1fps", async () => {
  const pending = deferred(); let block = false;
  const f = fixture({ handle: (path) => block && path.endsWith("/frame") ? pending.promise : undefined });
  assert.equal(f.calls.length, 0);
  await f.start();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].path, "/v1/sessions/session%2Fold/browser");
  assert.ok(f.calls.every((c) => c.nativeSessionId === "native-old" && !c.path.includes("token")));
  await f.time.tick(999); assert.equal(f.calls.length, 2);
  block = true;
  await f.time.tick(1); assert.equal(f.calls.length, 4);
  await f.time.tick(20_000); assert.equal(f.calls.length, 4);
  assert.equal(f.controller.getState().canInput, false);
  pending.resolve(frame(f.time.now())); await flush();
  await f.time.tick(999); assert.equal(f.calls.length, 4);
  f.controller.dispose(); assert.equal(f.time.size, 0);
});

test("permanently closed private bridge stops polling and instructs process restart", async () => {
  const f = fixture({ handle() { throw Object.assign(new Error("closed"), { status: 503, code: "browser_bridge_closed" }); } });
  await f.start();
  assert.equal(f.controller.getState().disposed, true);
  assert.equal(f.controller.getState().canInput, false);
  assert.match(f.controller.getState().message, /Restart the conversation process/);
  await f.time.tick(60000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.time.size, 0);
});

test("explicit server control permission required; unavailable browser stays lazy", async () => {
  for (const status of [
    { permissions: { view: true, control: false } },
    { permissions: { view: true } },
    { permissions: { view: false, control: true } },
    { capabilities: { liveView: true, takeover: false } },
    { ready: false },
    { control: { mode: "human" } },
  ]) {
    const f = fixture({ status }); await f.start();
    assert.equal(await f.controller.acquire(), false);
    assert.equal(await f.controller.input({ action: "reload" }), false);
    assert.equal(f.mutations("acquire").length, 0);
    if (status.ready === false) assert.equal(f.calls.length, 1);
    f.controller.dispose();
  }
});

test("an already-open panel follows lazy browser startup without starting it", async () => {
  const status = { ready: false };
  const f = fixture({ status }); await f.start();
  await f.time.tick(3000);
  assert.equal(f.calls.length, 4);
  assert.ok(f.calls.every(c => !c.body && !c.path.endsWith("/frame")));
  assert.equal(f.controller.getState().frame, null);
  assert.match(f.changes.at(-1).message, /has not opened a browser/);
  status.ready = true;
  await f.time.tick(1000);
  assert.equal(f.controller.getState().disposed, false);
  assert.equal(f.controller.getState().fresh, true);
  assert.equal(f.changes.at(-1).frame.frameId, "frame-1");
  assert.equal(f.controller.getState().canAcquire, true);
  f.controller.dispose();
});

test("agent browser close/reopen drops old frames and leases but keeps the panel polling", async () => {
  for (const takeover of [false, true]) {
    let replacement = null;
    const f = fixture({ handle(path, opts, time) {
      if (!replacement || opts.body) return;
      if (path.endsWith("/frame")) return { ...frame(time.now(), "replacement-frame"), browserSessionId: replacement.browserSessionId };
      return { ...binding, available: true, capabilities: { liveView: true, takeover: true }, permissions: { view: true, control: true }, control: { mode: "agent" }, ...replacement };
    } });
    await f.start();
    if (takeover) { await f.controller.acquire(); await f.time.tick(250); }
    replacement = { browserSessionId: "browser-new", ready: false };
    await f.time.tick(1000);
    assert.equal(f.controller.getState().disposed, false);
    assert.equal(f.controller.getState().frame, null);
    assert.equal(f.controller.getState().held, false);
    assert.equal(f.mutations("release").length, takeover ? 1 : 0);
    if (takeover) assert.equal(f.mutations("release")[0].body.browserSessionId, "browser-old");
    replacement.ready = true;
    await f.time.tick(1000);
    assert.equal(f.controller.getState().frame?.browserSessionId, "browser-new");
    assert.equal(f.controller.getState().canAcquire, true);
    assert.equal(f.controller.getState().canInput, false);
    assert.equal(f.mutations("acquire").length, takeover ? 1 : 0);
    f.controller.dispose();
  }
});

test("browser rotation between status and frame requires status to confirm the new browser", async () => {
  const status = {};
  const f = fixture({ status, handle: (path, _opts, time) => path.endsWith("/frame") ? { ...frame(time.now()), browserSessionId: "browser-new" } : undefined });
  await f.start();
  assert.equal(f.controller.getState().disposed, false);
  assert.equal(f.controller.getState().frame, null);
  assert.equal(f.controller.getState().canAcquire, false);
  await f.time.tick(2000);
  assert.equal(f.controller.getState().frame, null);
  status.browserSessionId = "browser-new";
  await f.time.tick(4000);
  assert.equal(f.controller.getState().frame.browserSessionId, "browser-new");
  f.controller.dispose();
});

test("a frame with the wrong native session still stops polling", async () => {
  const f = fixture({ handle: path => path.endsWith("/frame") ? { ...frame(), nativeSessionId: "native-other" } : undefined });
  await f.start();
  assert.equal(f.controller.getState().disposed, true);
  assert.equal(f.controller.getState().frame, null);
  await f.time.tick(10_000);
  assert.equal(f.calls.length, 2);
});

test("acknowledged lease plus post-acquire frame, renew at 10s, release stops renewal", async () => {
  const f = fixture(); await f.start();
  assert.equal(f.controller.getState().canAcquire, true);
  assert.equal(await f.controller.acquire(), true);
  assert.deepEqual(f.mutations("acquire")[0].body, { identity: "default", operation: "acquire", browserSessionId: "browser-old" });
  assert.equal(f.controller.getState().canInput, false);
  await f.time.tick(1000); assert.equal(f.controller.getState().canInput, true);
  await f.time.tick(RENEW_INTERVAL - 1001); assert.equal(f.mutations("renew").length, 0);
  await f.time.tick(1); assert.equal(f.mutations("renew").length, 1);
  await f.controller.release();
  assert.equal(f.controller.getState().held, false);
  await f.time.tick(20_000); assert.equal(f.mutations("renew").length, 1);
  assert.equal(f.mutations("release").length, 1);
  f.controller.dispose();
});

test("takeover gets a fresh frame within 250ms and active preview stays bounded at four polls per second", async () => {
  const f = fixture(); await f.start(); await f.controller.acquire();
  await f.time.tick(249); assert.equal(f.calls.filter(c => c.path.endsWith("/frame")).length, 1);
  await f.time.tick(1); assert.equal(f.controller.getState().canInput, true);
  await f.time.tick(750); assert.equal(f.calls.filter(c => c.path.endsWith("/frame")).length, 5);
  f.controller.dispose();
});

test("single-flight inputs consume frame before await and are never retried", async () => {
  const pending = deferred();
  const f = fixture({ handle: (_path, opts) => opts.body?.operation === "input" ? pending.promise : undefined });
  await f.start(); await f.controller.acquire(); await f.time.tick(1000);
  const frameId = f.controller.getState().frame.frameId;
  const input = f.controller.input({ action: "fill", ref: "@e1", text: "draft" });
  assert.equal(await f.controller.input({ action: "reload" }), false);
  assert.equal(f.controller.getState().frame, null);
  assert.deepEqual(f.mutations("input")[0].body, { identity: "default", operation: "input", browserSessionId: "browser-old", leaseId: "lease-old", frameId, request: { action: "fill", ref: "@e1", text: "draft" } });
  pending.reject(new Error("Connection interrupted")); assert.equal(await input, false);
  await f.time.tick(20_000);
  assert.equal(f.mutations("input").length, 1);
  assert.equal(f.mutations("acquire").length, 1);
  assert.equal(f.controller.getState().held, false);
  assert.equal(f.mutations("release").length, 1);
  assert.ok(f.changes.some((s) => s.message.includes("Nothing was retried")));
  f.controller.dispose();
});

test("failed acquisition/release is not retried, including concurrent disposal", async () => {
  const f = fixture({ handle: (_path, opts) => opts.body?.operation === "acquire" ? Promise.reject(new Error("unknown outcome")) : undefined });
  await f.start(); assert.equal(await f.controller.acquire(), false); await f.time.tick(40_000);
  assert.equal(f.mutations("acquire").length, 1);
  assert.equal(f.controller.getState().held, false);
  assert.match(f.controller.getState().message, /expires within 30 seconds/);
  f.controller.dispose();
  for (const dispose of [false, true]) {
    const pending = deferred();
    const g = fixture({ handle: (_path, opts) => opts.body?.operation === "release" ? pending.promise : undefined });
    await g.start(); await g.controller.acquire(); const release = g.controller.release();
    if (dispose) g.controller.dispose();
    pending.reject(new Error("unknown outcome")); assert.equal(await release, false);
    await g.time.tick(40_000); g.controller.dispose();
    assert.equal(g.mutations("release").length, 1);
    assert.equal(g.mutations("renew").length, 0);
  }
});

test("an explicitly rejected stale frame keeps the lease without replaying the rejected input", async () => {
  let reject = true;
  const f = fixture({ handle(_path, opts) {
    if (reject && opts.body?.operation === "input") { reject = false; throw Object.assign(new Error("stale"), { status: 409, code: "browser_frame_stale" }); }
  } });
  await f.start(); await f.controller.acquire(); await f.time.tick(250);
  assert.equal(await f.controller.input({ action: "resize", width: 390, height: 844 }), false);
  assert.equal(f.controller.getState().held, true); assert.equal(f.mutations("release").length, 0);
  await f.time.tick(250); assert.equal(f.mutations("input").length, 1);
  assert.equal(f.controller.getState().canInput, true);
  assert.equal(await f.controller.input({ action: "resize", width: 390, height: 844 }), true);
  f.controller.dispose();
});

test("successful input also needs a newly fetched frame", async () => {
  const f = fixture(); await f.start(); await f.controller.acquire(); await f.time.tick(1000);
  assert.equal(await f.controller.input({ action: "click", ref: "@e99" }), false);
  assert.equal(f.mutations("input").length, 0);
  assert.equal(await f.controller.input({ action: "click", ref: "@e1" }), true);
  assert.equal(f.controller.getState().canInput, false);
  await f.time.tick(1000); assert.equal(f.controller.getState().canInput, true);
  f.controller.dispose();
});

test("server-relative frame and lease expiry tolerate clock skew and recover from a delayed frame", async () => {
  for (const offset of [-50_000, 600_000]) {
    const delayed = deferred(), status = { control: { mode: "agent" } }; let block = false;
    const f = fixture({ status, handle(path, opts, time) {
      const serverTime = time.now() + offset;
      if (opts.body?.operation === "acquire") {
        status.control = { mode: "human" };
        return { ...binding, leaseId: "lease-old", serverTime, expiresAt: serverTime + 30_000 };
      }
      if (path.endsWith("/frame")) return block ? delayed.promise : { ...frame(serverTime), control: status.control };
    } });
    await f.start();
    assert.equal(f.controller.getState().fresh, true);
    assert.equal(await f.controller.acquire(), true);
    await f.time.tick(250);
    assert.equal(f.controller.getState().canInput, true);
    block = true;
    await f.time.tick(250);
    const captured = { ...frame(f.time.now() + offset, "delayed"), control: status.control };
    await f.time.tick(FRAME_TTL);
    delayed.resolve(captured); await flush();
    assert.equal(f.controller.getState().frame.frameId, "delayed");
    assert.equal(f.controller.getState().disposed, false);
    assert.equal(f.controller.getState().held, true);
    assert.equal(await f.controller.input({ action: "reload" }), false);
    block = false;
    await f.time.tick(250);
    assert.equal(f.controller.getState().canInput, true);
    assert.equal(f.mutations("input").length, 0);
    f.controller.dispose();
  }
});

test("frames outside the server freshness window are display-only until a fresh frame arrives", async () => {
  for (const age of [-1, FRAME_TTL]) {
    let offset = age;
    const f = fixture({ handle: (path, _opts, time) => path.endsWith("/frame") ? { ...frame(time.now()), createdAt: time.now() - offset, control: { mode: "human" } } : undefined });
    await f.start(); await f.controller.acquire(); await f.time.tick(250);
    assert.equal(f.controller.getState().disposed, false);
    assert.equal(f.controller.getState().canInput, false);
    offset = 0;
    await f.time.tick(250);
    assert.equal(f.controller.getState().canInput, true);
    f.controller.dispose();
  }
});

test("five-second freshness disables controls even while next poll is hung", async () => {
  const pending = deferred(); let block = false;
  const f = fixture({ handle: (path) => block && path.endsWith("/frame") ? pending.promise : undefined });
  await f.start(); await f.controller.acquire(); await f.time.tick(1000); block = true;
  await f.time.tick(FRAME_TTL - 1); assert.equal(f.controller.getState().canInput, true);
  await f.time.tick(1); assert.equal(f.controller.getState().canInput, false);
  assert.equal(f.changes.at(-1).fresh, false);
  assert.equal(await f.controller.input({ action: "back" }), false);
  f.controller.dispose(); pending.resolve(frame()); await flush();
});

test("failed renewal drops authority without retry; expiry disables hung renewal", async () => {
  for (const hang of [false, true]) {
    const pending = deferred();
    const f = fixture({ handle: (_path, opts) => opts.body?.operation === "renew" ? (hang ? pending.promise : Promise.reject(new Error("renew failed"))) : undefined });
    await f.start(); await f.controller.acquire(); await f.time.tick(30_000);
    assert.equal(f.mutations("renew").length, 1);
    assert.equal(f.controller.getState().held, false);
    assert.equal(f.controller.getState().canInput, false);
    f.controller.dispose();
    if (hang) { pending.resolve({ ...binding, leaseId: "lease-old", serverTime: f.time.now(), expiresAt: f.time.now() + 30_000 }); await flush(); }
  }
});

test("dispose captures old identity, clears all timers, aborts reads and releases once", async () => {
  const f = fixture(); await f.start(); await f.controller.acquire();
  f.controller.dispose(); f.controller.dispose();
  assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.time.size, 0);
  const release = f.mutations("release"); assert.equal(release.length, 1);
  assert.equal(release[0].nativeSessionId, "native-old");
  assert.equal(release[0].path, "/v1/sessions/session%2Fold/browser/control");
  assert.deepEqual(release[0].body, { identity: "default", operation: "release", browserSessionId: "browser-old", leaseId: "lease-old" });
  assert.equal(release[0].signal, undefined);
  await f.time.tick(60_000); assert.equal(f.mutations("renew").length, 0);
});

test("late acquire after selection/logout releases old lease without rendering", async () => {
  const pending = deferred();
  const f = fixture({ handle: (_path, opts) => opts.body?.operation === "acquire" ? pending.promise : undefined });
  await f.start(); const acquire = f.controller.acquire(); f.controller.dispose();
  const count = f.changes.length;
  pending.resolve({ ...binding, leaseId: "late-lease", serverTime: f.time.now(), expiresAt: f.time.now() + 30_000 });
  assert.equal(await acquire, false);
  assert.equal(f.changes.length, count);
  assert.equal(f.mutations("release")[0].body.leaseId, "late-lease");
  assert.equal(f.time.size, 0);
});

test("hide/show invalidates pending reads and resumes even if the old response arrives late", async () => {
  const pending = deferred(); let block = true;
  const f = fixture({ handle: path => block && path.endsWith("/frame") ? pending.promise : undefined });
  await f.start();
  f.controller.setVisible(false);
  assert.equal(f.calls.at(-1).signal.aborted, true);
  await f.time.tick(20_000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.controller.getState().disposed, false);
  block = false;
  f.controller.setVisible(true); await flush();
  assert.equal(f.controller.getState().frame.frameId, "frame-1", "resume does not wait for an aborted request to settle");
  pending.resolve(frame(f.time.now(), "before-hide")); await flush();
  assert.equal(f.controller.getState().frame.frameId, "frame-1");
  assert.equal(f.calls.at(-1).signal.aborted, false);
  f.controller.dispose();
});

test("hide/show never restores a late acquire or renewal", async () => {
  for (const operation of ["acquire", "renew"]) {
    const pending = deferred();
    const f = fixture({ handle: (_path, opts) => opts.body?.operation === operation ? pending.promise : undefined });
    await f.start();
    let acquire;
    if (operation === "acquire") acquire = f.controller.acquire();
    else { await f.controller.acquire(); await f.time.tick(RENEW_INTERVAL); }
    f.controller.setVisible(false);
    f.controller.setVisible(true);
    pending.resolve({ ...binding, leaseId: "lease-old", serverTime: f.time.now(), expiresAt: f.time.now() + 30_000 });
    if (acquire) assert.equal(await acquire, false);
    await flush(); await f.time.tick(30_000);
    assert.equal(f.controller.getState().held, false);
    assert.equal(f.controller.getState().canInput, false);
    assert.equal(f.mutations("release").length, 1);
    assert.equal(f.mutations("acquire").length, 1);
    assert.equal(f.mutations("renew").length, operation === "renew" ? 1 : 0);
    f.controller.dispose();
  }
});

test("late previews cannot render after disposal or restore pre-acquire frame", async () => {
  const pending = deferred(); let block = false;
  const f = fixture({ handle: (path) => block && path.endsWith("/frame") ? pending.promise : undefined });
  await f.start(); block = true; await f.time.tick(1000);
  await f.controller.acquire();
  pending.resolve(frame(f.time.now(), "pre-acquire")); await flush();
  assert.equal(f.controller.getState().frame, null);
  f.controller.dispose();
  const g = fixture({ handle: (path) => path.endsWith("/frame") ? Promise.resolve(frame()) : undefined });
  g.controller.start(); g.controller.dispose(); await flush();
  assert.equal(g.calls.length, 1);
  assert.equal(g.controller.getState().frame, null);
});

test("replacement identity fails closed; permissions revoked release old lease", async () => {
  let replace = false;
  const f = fixture({ handle: (path) => replace && !path.endsWith("/control") ? Promise.resolve({ ...binding, nativeSessionId: "native-new" }) : undefined });
  await f.start(); await f.controller.acquire(); replace = true; await f.time.tick(1000);
  assert.equal(f.controller.getState().disposed, true);
  assert.equal(f.mutations("release")[0].nativeSessionId, "native-old");
  const status = {};
  const g = fixture({ status }); await g.start(); await g.controller.acquire();
  status.permissions = { view: true, control: false }; await g.time.tick(1000);
  assert.equal(g.controller.getState().held, false);
  assert.equal(g.mutations("release").length, 1); g.controller.dispose();
});

test("read errors use bounded backoff; authorization errors stop polling", async () => {
  const f = fixture({ handle: () => Promise.reject(new Error("offline")) });
  await f.start(); await f.time.tick(30_000);
  assert.equal(f.calls.length, 6); // 0, 2s, 6s, 14s, 22s, 30s
  f.controller.dispose();
  const g = fixture({ handle: () => Promise.reject(Object.assign(new Error("forbidden"), { status: 403 })) });
  await g.start(); await g.time.tick(30_000); assert.equal(g.calls.length, 1);
  assert.equal(g.controller.getState().canAcquire, false);
});

test("bounded canonical JPEG frames, identities, timestamps and refs validated", () => {
  assert.equal(validateFrame(frame(), "native-old").frameId, "frame-1");
  const bad = [
    { data: "PHN2Zz4=" }, { data: "/9j/AB==" }, { data: "/9j/AA==\n" }, { data: "A".repeat(819204) },
    { mimeType: "image/svg+xml" }, { width: 1 }, { nativeSessionId: "new" }, { browserSessionId: "" },
    { createdAt: NaN }, { createdAt: -1 }, { serverTime: undefined }, { frameId: "" },
    { refs: Array.from({ length: 101 }, () => ({ ref: "@e1", role: "button", name: "x" })) },
    { refs: [{ ref: "@e1", role: "button", name: "x".repeat(513) }] },
    { refs: [{ ref: "#selector", role: "button", name: "x" }] },
    { url: "javascript:alert(1)" }, { url: "ws://127.0.0.1/private" }, { url: "https://user:secret@example.test/" }, { url: "x".repeat(4097) },
  ];
  for (const patch of bad) assert.throws(() => validateFrame({ ...frame(), ...patch }, "native-old"));
  const bytes = Buffer.alloc(600 * 1024); bytes[0] = 255; bytes[1] = 216; bytes[2] = 255;
  assert.doesNotThrow(() => validateFrame({ ...frame(), data: bytes.toString("base64") }, "native-old"));
});

test("human input allows only strict ref/key/scroll/navigation shapes", () => {
  const refs = frame().refs;
  for (const input of [{ action: "click", ref: "@e1" }, { action: "fill", ref: "@e1", text: "" }, { action: "press", key: "Control+a" }, { action: "scroll", direction: "down", amount: 2000 }, { action: "open", url: "https://example.org" }, { action: "reload" }]) assert.deepEqual(validateInput(input, refs), input);
  for (const input of [{ action: "click", x: 1, y: 2 }, { action: "click", ref: "@e2" }, { action: "fill", ref: "@e1", text: "\0" }, { action: "press", key: "--flag" }, { action: "scroll", direction: "down", amount: 2001 }, { action: "open", url: "javascript:alert(1)" }, { action: "open", url: "https://user:password@example.org" }, { action: "eval", script: "1" }, { action: "reload", principal: "operator" }]) assert.throws(() => validateInput(input, refs));
});

class FakeElement {
  constructor(tag, ownerDocument) { this.tag = tag; this.ownerDocument = ownerDocument; this.children = []; this.attributes = {}; this.style = {}; this.value = ""; this.textContent = ""; this.listeners = {}; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; if (key === "src") this.src = ""; }
  addEventListener(key, fn) { this.listeners[key] = fn; }
  set innerHTML(_) { throw new Error("HTML interpolation forbidden"); }
}
test("DOM adapter renders page labels as text only and clears in-memory images/drafts", async () => {
  const doc = { createElement: (tag) => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const f = fixture({ handle: (path, _opts, time) => path.endsWith("/frame") ? Promise.resolve({ ...frame(time.now()), refs: [{ ref: "@e1", role: "button", name: "<img src=x onerror=alert(1)>" }] }) : undefined });
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const all = (el) => [el, ...el.children.flatMap(all)];
  const nodes = all(root), image = nodes.find((n) => n.tag === "img");
  assert.equal(image.src, "data:image/jpeg;base64,/9j/AA==");
  assert.ok(nodes.some((n) => n.tag === "option" && n.textContent.includes("<img src=x onerror=alert(1)>")));
  const text = nodes.find((n) => n.tag === "textarea"); text.value = "not persisted";
  mounted.dispose(); assert.equal(root.children.length, 0); assert.equal(image.src, ""); assert.equal(text.value, "");
});

test("recording indicator follows the family status and clears after discard", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const status = { recording: "demo" }, f = fixture({ status });
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const all = el => [el, ...el.children.flatMap(all)];
  const notice = all(root).find(el => el.textContent?.includes("Recording demo"));
  assert.ok(notice);
  status.recording = null;
  await f.time.tick(1000);
  assert.doesNotMatch(notice.textContent, /Recording/);
  mounted.dispose();
});

test("tab bar follows frame discovery, switches under control and clears same-looking page drafts", async () => {
  const doc = { createElement: (tag) => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const tabs = [{ tabId: "t1", title: "Original", active: true }];
  const f = fixture();
  const request = async (path, opts) => {
    const result = await f.request(path, opts);
    if (path.endsWith("/frame")) result.tabs = structuredClone(tabs);
    return result;
  };
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request, ...f.time });
  const all = el => [el, ...el.children.flatMap(all)];
  const find = label => all(root).find(el => el.textContent === label || el.attributes["aria-label"] === label);
  await flush();
  assert.equal(find("New tab").disabled, true);
  tabs.push({ tabId: "t3", title: "<script>popup</script>", active: false });
  await f.time.tick(1000);
  assert.equal(find(tabs[1].title).disabled, true);
  find("Take control").listeners.click(); await flush(); await f.time.tick(250);
  const popup = find(tabs[1].title);
  assert.equal(popup.disabled, false);
  await f.time.tick(250); assert.equal(find(tabs[1].title), popup);
  const address = find("Browser URL"), refs = all(root).find(el => el.attributes["aria-label"] === "Accessibility reference");
  refs.value = "@e1"; address.value = "draft"; address.listeners.input();
  popup.listeners.click(); await flush();
  assert.deepEqual(f.mutations("input")[0].body.request, { action: "tab_switch", tabId: "t3" });
  assert.equal(find("New tab").disabled, true);
  tabs[0].active = false; tabs[1].active = true;
  await f.time.tick(250);
  assert.equal(address.value, frame().url); assert.equal(refs.value, "");
  assert.equal(popup.attributes["aria-pressed"], "true");
  find(`Close ${tabs[1].title}`).listeners.click(); await flush();
  assert.deepEqual(f.mutations("input")[1].body.request, { action: "tab_close", tabId: "t3" });
  tabs.pop(); tabs[0].active = true; await f.time.tick(250);
  assert.equal(find("Close Original").disabled, true);
  find("New tab").listeners.click(); await flush();
  assert.deepEqual(f.mutations("input")[2].body.request, { action: "tab_new" });
  mounted.dispose();
});

test("tab metadata and human tab requests require a bounded current inventory", () => {
  const tab = { tabId: "t1", active: true, title: "Page" };
  for (const tabs of [[], [tab, tab], [{ ...tab, active: false }], [{ ...tab, title: "x".repeat(257) }], [{ ...tab, tabId: "target" }]]) {
    assert.throws(() => validateFrame({ ...frame(), tabs }, "native-old"));
  }
  for (const request of [{ action: "tab_switch", tabId: "t2" }, { action: "tab_close", tabId: "t1" }, { action: "tab_new", url: "x" }]) {
    assert.throws(() => validateInput(request, [], { tabs: [tab] }));
  }
});

test("mounted panel clears old pixels while waiting for a restarted browser's first frame", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const pending = deferred(); let replaced = false;
  const f = fixture({ handle(path, opts) {
    if (!replaced || opts.body) return;
    if (path.endsWith("/frame")) return pending.promise;
    return { ...binding, browserSessionId: "browser-new", available: true, ready: true,
      capabilities: { liveView: true, takeover: true }, permissions: { view: true, control: true }, control: { mode: "agent" } };
  } });
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const all = el => [el, ...el.children.flatMap(all)];
  const image = all(root).find(n => n.tag === "img");
  assert.equal(image.hidden, false);
  replaced = true; await f.time.tick(1000);
  assert.equal(image.hidden, true);
  assert.equal(image.src, "");
  pending.resolve({ ...frame(f.time.now()), browserSessionId: "browser-new", data: "/9j/AQ==" });
  await flush();
  assert.equal(image.hidden, false);
  assert.equal(image.src, "data:image/jpeg;base64,/9j/AQ==");
  mounted.dispose();
  assert.equal(f.time.size, 0);
});

test("takeover, renewal and release keep the preview stable without enabling stale input", async () => {
  const doc = { createElement: (tag) => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const f = fixture();
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const all = (el) => [el, ...el.children.flatMap(all)];
  const nodes = all(root), image = nodes.find((n) => n.tag === "img");
  const refs = nodes.find((n) => n.attributes["aria-label"] === "Accessibility reference");
  const actions = nodes.find((n) => n.tag === "fieldset" && n.className !== "browser-resolution");
  const button = (name) => nodes.find((n) => n.tag === "button" && n.textContent === name);
  button("Take control").listeners.click(); await flush();
  assert.equal(image.hidden, false);
  assert.equal(image.attributes["data-stale"], "false");
  assert.equal(actions.disabled, true);
  await f.time.tick(1000);
  refs.value = "@e1"; refs.listeners.change();
  assert.equal(button("Click reference").disabled, false);
  await f.time.tick(RENEW_INTERVAL - 1000);
  assert.equal(f.mutations("renew").length, 1);
  assert.equal(image.hidden, false);
  assert.equal(image.attributes["data-stale"], "false");
  assert.equal(refs.value, "@e1");
  assert.equal(actions.disabled, false);
  assert.equal(button("Click reference").disabled, false);
  await f.time.tick(1000);
  assert.equal(image.attributes["data-stale"], "false");
  assert.equal(refs.value, "@e1");
  assert.equal(button("Click reference").disabled, false);
  button("Release control").listeners.click(); await flush();
  assert.equal(image.hidden, false);
  assert.equal(refs.value, "");
  mounted.dispose();
});

test("clicking a scaled preview focuses keyboard capture; typing and IME are sent once in order", async () => {
  const doc = { createElement: (tag) => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const f = fixture();
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const all = (el) => [el, ...el.children.flatMap(all)], nodes = all(root);
  const image = nodes.find(n => n.tag === "img");
  const keyboard = nodes.find(n => n.attributes["aria-label"] === "Type in browser preview");
  let focused = false;
  keyboard.focus = () => { focused = true; };
  image.getBoundingClientRect = () => ({ left: 10, top: 20, width: 640, height: 360 });
  nodes.find(n => n.textContent === "Take control" && n.tag === "button").listeners.click(); await flush(); await f.time.tick(1000);
  image.listeners.click({ clientX: 170, clientY: 120 }); await flush();
  assert.equal(focused, true);
  assert.deepEqual(f.mutations("input").at(-1).body.request, { action: "pointer", x: 320, y: 200 });
  keyboard.value = "Hello"; keyboard.listeners.input({ isComposing: false });
  assert.equal(keyboard.value, "");
  await f.time.tick(1000);
  assert.deepEqual(f.mutations("input").at(-1).body.request, { action: "type", text: "Hello" });
  let prevented = false;
  keyboard.listeners.keydown({ key: "@", ctrlKey: true, altKey: true, getModifierState: () => true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, "AltGr text must go through native composition/input");
  keyboard.value = "世界"; keyboard.listeners.input({ isComposing: true });
  keyboard.listeners.compositionend(); keyboard.listeners.input({ isComposing: false });
  await f.time.tick(1000);
  assert.equal(f.mutations("input").filter(c => c.body.request.text === "世界").length, 1);
  mounted.dispose(); assert.equal(f.time.size, 0); assert.equal(keyboard.value, "");
});

test("wheel is intercepted only during takeover; resolution changes reach the browser and preview expansion is local", async () => {
  const doc = { createElement: (tag) => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  let width = 1280, height = 720, human = false, seq = 0;
  const f = fixture({ handle(path, opts, time) {
    if (opts.body?.operation === "acquire") human = true;
    if (opts.body?.operation === "release") human = false;
    if (opts.body?.request?.action === "resize") ({ width, height } = opts.body.request);
    if (path.endsWith("/frame")) return { ...frame(time.now(), `s-${++seq}`), width, height, control: { mode: human ? "human" : "agent" } };
  } });
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time }); await flush();
  const all = el => [el, ...el.children.flatMap(all)], nodes = all(root);
  const image = nodes.find(n => n.tag === "img"), viewport = nodes.find(n => n.className === "browser-viewport");
  const button = name => nodes.find(n => n.tag === "button" && n.textContent === name);
  image.getBoundingClientRect = () => ({ left: 10, top: 20, width: 640, height: 360 });
  let intercepted = 0;
  const wheel = { clientX: 170, clientY: 120, deltaX: 3, deltaY: 20, deltaMode: 0, preventDefault() { intercepted++; } };
  image.listeners.wheel(wheel); assert.equal(intercepted, 0);
  button("Take control").listeners.click(); await flush(); await f.time.tick(250);
  image.listeners.wheel(wheel); await flush(); assert.equal(intercepted, 1);
  assert.deepEqual(f.mutations("input").at(-1).body.request, { action: "wheel", x: 320, y: 200, deltaX: 6, deltaY: 40 });
  await f.time.tick(250);
  const widthInput = nodes.find(n => n.min === "320"), heightInput = nodes.find(n => n.min === "240");
  widthInput.value = "390"; heightInput.value = "844"; widthInput.listeners.input();
  button("Apply resolution").listeners.click(); await flush(); await f.time.tick(250);
  assert.deepEqual(f.mutations("input").at(-1).body.request, { action: "resize", width: 390, height: 844 });
  assert.equal(viewport.style.aspectRatio, "390 / 844");
  assert.equal(widthInput.value, "390"); assert.equal(heightInput.value, "844");
  const mutations = f.mutations("input").length;
  button("Expand preview").listeners.click(); assert.match(viewport.className, /is-expanded/);
  assert.doesNotMatch(viewport.className, /is-fullscreen/);
  button("Full screen").listeners.click(); assert.match(viewport.className, /is-fullscreen/);
  assert.doesNotMatch(viewport.className, /is-expanded/);
  button("Exit fullscreen").listeners.click(); assert.match(viewport.className, /is-expanded/);
  button("Restore preview").listeners.click(); assert.equal(viewport.className, "browser-viewport");
  button("Fit preview").listeners.click(); assert.equal(viewport.className, "browser-viewport");
  assert.equal(f.mutations("input").length, mutations);
  widthInput.value = "2561"; widthInput.listeners.input(); button("Apply resolution").listeners.click(); await flush();
  assert.equal(f.mutations("input").length, mutations);
  mounted.dispose();
});

test("URL bar reflects acknowledged location, preserves a draft through refresh, and Enter navigates without model input", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  let location = "https://example.test/start", human = false, seq = 0;
  const f = fixture({ handle(path, opts, time) {
    if (opts.body?.operation === "acquire") human = true;
    if (opts.body?.request?.action === "open") location = opts.body.request.url;
    if (path.endsWith("/frame")) return { ...frame(time.now(), `url-${++seq}`), url: location, control: { mode: human ? "human" : "agent" } };
  } });
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time }); await flush();
  const all = el => [el, ...el.children.flatMap(all)], nodes = all(root);
  const address = nodes.find(n => n.attributes["aria-label"] === "Browser URL");
  assert.equal(address.value, location); assert.equal(address.readOnly, true);
  nodes.find(n => n.tag === "button" && n.textContent === "Take control").listeners.click(); await flush(); await f.time.tick(250);
  address.value = "https://example.test/next"; address.listeners.input();
  await f.time.tick(500); assert.equal(address.value, "https://example.test/next");
  address.listeners.keydown({ key: "Enter", preventDefault() {} }); await flush(); await f.time.tick(250);
  assert.deepEqual(f.mutations("input").at(-1).body.request, { action: "open", url: "https://example.test/next" });
  assert.equal(address.value, location);
  mounted.dispose(); assert.equal(address.value, "");
});

test("app lifecycle seams dispose browser before auth reset and preserve file mode", async () => {
  const app = await readFile(new URL("./app.mjs", import.meta.url), "utf8");
  assert.match(app, /function logout[^]*?closeContextPane\(\)[^]*?token = ""/);
  assert.match(app, /function closeTab[^]*?if \(current\?\.id === id\) \{\s*closeContextPane\(\{ remember: true \}\)/);
  assert.match(app, /function openContextPane\(path\)[^]*?closeContextPane\(\)[^]*?pane.dataset.mode = "file"/);
  assert.match(app, /visibilitychange[^]*?updateControls\(\)/);
  assert.match(app, /function syncBrowserPane[^]*?!document.hidden[^]*?browserPanel\.setVisible\(true\)[^]*?browserPanel\.suspend\(\)/);
  assert.doesNotMatch(app, /function browserViewAvailable[^}]*document.hidden/);
  assert.match(app, /browserBinding\?\.ctx === ctx\) closeContextPane\(\)/);
  assert.match(app, /createTransport\(\(\) => ownToken\)/);
  assert.match(app, /if \(block.type === "image"\)/);
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  assert.match(html, /id="open-browser"/);
  assert.match(html, /img-src[^;]*data:/);
});

test("hiding the host tab leaves the same pane mounted and resumes read-only", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const f = fixture();
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const [panel] = root.children, all = el => [el, ...el.children.flatMap(all)], nodes = all(panel);
  const button = name => nodes.find(n => n.tag === "button" && n.textContent === name);
  const image = nodes.find(n => n.tag === "img");
  button("Expand preview").listeners.click();
  button("Take control").listeners.click(); await flush(); await f.time.tick(250);
  assert.equal(image.hidden, false);
  assert.equal(image.attributes["data-interactive"], "true");
  mounted.setVisible(false);
  assert.equal(root.children[0], panel);
  assert.equal(mounted.getViewState().mode, "expanded");
  assert.equal(image.hidden, true);
  assert.equal(f.mutations("release").length, 1);
  const calls = f.calls.length;
  await f.time.tick(60_000);
  assert.equal(f.calls.length, calls);
  mounted.setVisible(true); await flush();
  assert.equal(root.children[0], panel);
  assert.equal(mounted.getViewState().mode, "expanded");
  assert.equal(image.hidden, false);
  assert.equal(image.attributes["data-interactive"], "false");
  assert.equal(button("Take control").disabled, false);
  assert.equal(f.mutations("acquire").length, 1);
  mounted.dispose();
});

test("parking keeps pixels and disclosure state but drops controls, refs and drafts until a fresh preview", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const pending = deferred(); let waiting = false;
  const f = fixture({ handle: (path, opts) => waiting && !opts.body && path.endsWith("/browser") ? pending.promise : undefined });
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const [panel] = root.children, all = node => [node, ...node.children.flatMap(all)], nodes = all(panel);
  const image = nodes.find(n => n.tag === "img"), details = nodes.find(n => n.tag === "details");
  const byLabel = label => nodes.find(n => n.attributes["aria-label"] === label);
  nodes.find(n => n.textContent === "Take control").listeners.click(); await flush(); await f.time.tick(250);
  details.open = true;
  byLabel("Browser URL").value = "https://private-draft.test/";
  nodes.find(n => n.tag === "textarea").value = "unsent draft";
  assert.equal(image.attributes["data-interactive"], "true");
  const pixels = image.src;
  mounted.suspend(); await flush();
  assert.equal(f.mutations("release").length, 1);
  assert.equal(image.src, pixels);
  assert.equal(image.attributes["data-interactive"], "false");
  assert.equal(image.attributes["data-stale"], "true");
  assert.equal(byLabel("Browser identity").disabled, true);
  assert.equal(byLabel("Accessibility reference").children.length, 1);
  assert.equal(byLabel("Browser URL").value, "");
  assert.ok(nodes.filter(n => n.tag === "textarea").every(n => n.value === ""));
  const requests = f.calls.length;
  await f.time.tick(30_000);
  assert.equal(f.calls.length, requests);
  waiting = true; mounted.setVisible(true); await flush();
  assert.equal(image.src, pixels, "no blank frame while status is pending");
  assert.equal(details.open, true);
  assert.equal(root.children[0], panel);
  pending.reject(Object.assign(new Error("Access denied"), { status: 403 })); await flush();
  assert.equal(image.hidden, true, "failed revalidation clears the retained preview");
  assert.equal(f.mutations("acquire").length, 1);
  mounted.dispose();
});

test("a resumed pane clears parked pixels as soon as status reports a different browser", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const pending = deferred(); let replaced = false;
  const f = fixture({ handle(path, opts) {
    if (!replaced || opts.body) return;
    if (path.endsWith("/frame")) return pending.promise;
    return { ...binding, browserSessionId: "browser-new", available: true, ready: true,
      permissions: { view: true, control: true }, capabilities: { liveView: true, takeover: true }, control: { mode: "agent" } };
  } });
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time });
  await flush();
  const all = node => [node, ...node.children.flatMap(all)], image = all(root).find(node => node.tag === "img");
  mounted.suspend();
  assert.equal(image.hidden, false);
  replaced = true; mounted.setVisible(true); await flush();
  assert.equal(image.hidden, true, "do not wait for the replacement browser's frame to clear the old one");
  pending.resolve({ ...frame(f.time.now()), browserSessionId: "browser-new" }); await flush();
  assert.equal(image.hidden, false);
  assert.equal(image.attributes["data-interactive"], "false");
  mounted.dispose();
});

test("corner drag shrinks and grows the pane with the preview without sending browser input", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc), defaultView: { innerHeight: 960 } }, root = new FakeElement("div", doc);
  const f = fixture(); let paneWidth = 600, capture;
  const paneResize = { getWidth: () => paneWidth, setWidth: width => { paneWidth = width; } };
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time, paneResize });
  await flush();
  const all = el => [el, ...el.children.flatMap(all)], nodes = all(root);
  const viewport = nodes.find(n => n.className === "browser-viewport");
  viewport.getBoundingClientRect = () => ({ height: parseInt(viewport.style.height) || 320 });
  const handle = nodes.find(n => n.className === "browser-resize-handle");
  assert.ok(viewport.children.includes(handle));
  handle.focus = () => {};
  handle.setPointerCapture = id => { capture = id; };
  handle.hasPointerCapture = id => id === capture;
  handle.releasePointerCapture = () => { capture = null; };
  const pointer = { pointerId: 1, isPrimary: true, button: 0, clientX: 820, clientY: 450, preventDefault() {} };
  handle.listeners.pointerdown(pointer);
  handle.listeners.pointermove({ ...pointer, pointerId: 2, clientX: 920, clientY: 400 });
  assert.equal(paneWidth, 600);
  handle.listeners.pointermove({ ...pointer, clientX: 920, clientY: 400 });
  assert.equal(paneWidth, 500);
  assert.equal(viewport.style.height, "270px");
  assert.equal(viewport.style.width, undefined, "preview follows the pane rather than setting its own width");
  handle.listeners.pointermove({ ...pointer, clientX: 780, clientY: 470 });
  assert.equal(paneWidth, 640);
  assert.equal(viewport.style.height, "340px");
  handle.listeners.pointerup(pointer);
  assert.equal(capture, null);
  handle.listeners.keydown({ key: "ArrowRight", shiftKey: true, preventDefault() {} });
  handle.listeners.keydown({ key: "ArrowUp", preventDefault() {} });
  assert.equal(paneWidth, 600);
  assert.equal(viewport.style.height, "330px");
  nodes.find(n => n.textContent === "Fit preview").listeners.click();
  assert.equal(viewport.style.height, "");
  assert.equal(paneWidth, 600);
  assert.equal(f.mutations("input").length, 0);
  mounted.dispose();
});

for (const mode of ["normal", "expanded", "fullscreen"]) {
  test(`layout snapshot restores ${mode} and dimensions without restoring browser authority or drafts`, async () => {
    const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
    const f = fixture();
    const viewState = { mode, width: "875px", height: "62vh", frameId: "old-frame", leaseId: "old-lease", text: "private draft", url: "https://draft.test/" };
    const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time, viewState });
    const all = el => [el, ...el.children.flatMap(all)], nodes = all(root);
    const viewport = nodes.find(n => n.className?.startsWith("browser-viewport"));
    const expected = { mode, height: "62vh", identity: "default" };
    assert.deepEqual(mounted.getViewState(), expected);
    assert.equal(viewport.className, `browser-viewport${mode === "normal" ? "" : ` is-${mode}`}`);
    assert.equal(viewport.style.width, undefined);
    const pressed = label => nodes.find(n => n.tag === "button" && n.textContent === label).attributes["aria-pressed"];
    assert.equal(pressed(mode === "expanded" ? "Restore preview" : "Expand preview"), String(mode === "expanded"));
    assert.equal(pressed(mode === "fullscreen" ? "Exit fullscreen" : "Full screen"), String(mode === "fullscreen"));
    await flush();
    assert.deepEqual(mounted.getViewState(), expected);
    assert.equal(f.calls.filter(c => c.body).length, 0);
    assert.ok(nodes.filter(n => n.tag === "textarea").every(n => n.value === ""));
    assert.equal(nodes.find(n => n.attributes["aria-label"] === "Browser URL").value, "https://example.test/start");
    viewport.style.height = "540px";
    const snapshot = mounted.getViewState();
    assert.equal(snapshot.height, "540px");
    snapshot.mode = "fullscreen"; snapshot.height = "1px";
    assert.deepEqual(mounted.getViewState(), { ...expected, height: "540px" });
    nodes.find(n => n.tag === "button" && n.textContent === "Fit preview").listeners.click();
    assert.deepEqual(mounted.getViewState(), { mode: "normal", height: "", identity: "default" });
    nodes.find(n => n.tag === "button" && n.textContent === "Take control").listeners.click();
    await flush();
    mounted.dispose(); await flush();
    assert.equal(f.mutations("release").length, 1);
    assert.equal(f.mutations("input").length, 0);
    assert.equal(f.time.size, 0);
  });
}

function identityFixture(handle) {
  const modes = new Map();
  return fixture({ handle(path, opts, time) {
    const parsed = new URL(path, "https://rpc.test"), identity = opts.body?.identity || parsed.searchParams.get("identity") || "default";
    const intercepted = handle?.(path, opts, time, identity);
    if (intercepted !== undefined) return intercepted;
    const ownBinding = { ...binding, identity, browserSessionId: `browser-${identity}` };
    if (opts.body) {
      const op = opts.body.operation;
      if (op === "acquire") modes.set(identity, "human");
      if (op === "release") modes.set(identity, "agent");
      return { ...ownBinding, leaseId: `lease-${identity}`, serverTime: time.now(), expiresAt: time.now() + 30_000, accepted: true };
    }
    const control = { mode: modes.get(identity) || "agent" };
    if (parsed.pathname.endsWith("/frame")) return { ...frame(time.now()), ...ownBinding, url: `https://${identity}.test/`, control };
    return { ...ownBinding, identities: [{ name: "default", ready: true }, { name: "work", ready: true }], available: true, ready: true, ownership: "tab", capabilities: { liveView: true, takeover: true }, permissions: { view: true, control: true }, control };
  } });
}

test("pane remount restores its named identity without restoring control or drafts", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) };
  const f = identityFixture();
  const options = { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time };
  const all = el => [el, ...el.children.flatMap(all)];
  const root = new FakeElement("div", doc);
  let mounted = mountBrowserPanel(root, options);
  await flush();
  const selector = all(root).find(n => n.attributes["aria-label"] === "Browser identity");
  selector.value = "work"; selector.listeners.change(); await flush();
  all(root).find(n => n.textContent === "Take control").listeners.click(); await flush();
  const saved = mounted.getViewState();
  assert.equal(saved.identity, "work");
  mounted.dispose(); await flush();
  assert.equal(f.mutations("release").at(-1).body.identity, "work");

  // A second switch before discovery finishes must not overwrite the selection.
  mounted = mountBrowserPanel(root, { ...options, viewState: saved });
  assert.equal(mounted.getViewState().identity, "work");
  const pending = mounted.getViewState(); mounted.dispose();
  mounted = mountBrowserPanel(root, { ...options, viewState: pending });
  await flush();
  const nodes = all(root);
  assert.equal(nodes.find(n => n.attributes["aria-label"] === "Browser identity").value, "work");
  assert.equal(nodes.find(n => n.attributes["aria-label"] === "Browser URL").value, "https://work.test/");
  assert.ok(nodes.filter(n => n.tag === "textarea").every(n => n.value === ""));
  assert.equal(f.mutations("acquire").length, 1, "restoration never reacquires control");
  assert.equal(f.mutations("input").length, 0);
  mounted.dispose(); await flush();
  assert.equal(f.time.size, 0);
});

for (const identity of ["closed", "INVALID", "../work"]) test(`unavailable or invalid saved identity ${identity} falls back to default`, async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const f = identityFixture();
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time, viewState: { identity } });
  await flush();
  assert.equal(mounted.getViewState().identity, "default");
  assert.ok(f.calls.every(call => !call.path.includes("?identity=")));
  mounted.dispose();
});

test("identity switching clears bindings and polls immediately despite an old hung read", async () => {
  for (const operation of ["status", "frame"]) {
    const pending = deferred(); let block = false;
    const f = identityFixture((path, opts, _time, identity) => {
      if (block && !opts.body && identity === "default" && path.endsWith(operation === "status" ? "/browser" : "/frame")) return pending.promise;
    });
    await f.start(); block = true; await f.time.tick(1000);
    const oldSignal = f.calls.at(-1).signal;
    assert.equal(f.controller.selectIdentity("unknown"), false);
    assert.equal(f.controller.selectIdentity("Work"), false);
    assert.equal(f.controller.selectIdentity("work"), true);
    assert.equal(f.controller.getState().frame, null);
    assert.equal(f.controller.getState().status, null);
    assert.equal(f.controller.getState().held, false);
    assert.equal(oldSignal.aborted, true);
    await flush();
    assert.equal(f.controller.getState().frame.identity, "work", "new identity does not wait for old read settlement");
    pending.resolve(operation === "frame" ? { ...frame(), identity: "default" } : { ...binding, identity: "default" });
    await flush();
    assert.equal(f.controller.getState().frame.identity, "work");
    assert.equal(f.controller.getState().frame.browserSessionId, "browser-work");
    assert.equal(f.controller.getState().canInput, false);
    assert.ok(f.calls.slice(-2).every(call => call.path.endsWith("?identity=work") && call.nativeSessionId === "native-old"));
    await f.controller.acquire(); await f.time.tick(250);
    assert.equal(await f.controller.input({ action: "click", ref: "@e1" }), true);
    const input = f.mutations("input")[0].body;
    assert.equal(input.identity, "work"); assert.equal(input.browserSessionId, "browser-work"); assert.equal(input.leaseId, "lease-work");
    f.controller.dispose(); assert.equal(f.mutations("release")[0].body.identity, "work");
  }
});

test("identity selector is locked during acquisition, takeover and pending release", async () => {
  const pendingAcquire = deferred(), pendingRelease = deferred();
  const f = identityFixture((_path, opts) => opts.body?.operation === "acquire" ? pendingAcquire.promise : opts.body?.operation === "release" ? pendingRelease.promise : undefined);
  await f.start(); const acquire = f.controller.acquire();
  assert.equal(f.controller.getState().canSwitchIdentity, false); assert.equal(f.controller.selectIdentity("work"), false);
  pendingAcquire.resolve({ ...binding, identity: "default", browserSessionId: "browser-default", leaseId: "lease-default", serverTime: f.time.now(), expiresAt: f.time.now() + 30000 });
  assert.equal(await acquire, true);
  assert.equal(f.controller.selectIdentity("work"), false);
  const release = f.controller.release();
  assert.equal(f.controller.selectIdentity("work"), false);
  pendingRelease.resolve({ ...binding, identity: "default", browserSessionId: "browser-default", accepted: true });
  assert.equal(await release, true); assert.equal(f.controller.selectIdentity("work"), true);
  await flush();
  assert.equal(f.controller.getState().held, false); f.controller.dispose();
});

for (const operation of ["status", "frame", "acquire", "renew", "release", "input"]) test(`frontend rejects cross-identity ${operation} results`, async () => {
  let wrong = false;
  const f = identityFixture((path, opts, time, identity) => {
    const op = opts.body?.operation || (path.includes("/frame") ? "frame" : "status");
    if (wrong && op === operation) return { ...frame(time.now()), identity: "other", browserSessionId: `browser-${identity}`, available: true, ready: true, leaseId: `lease-${identity}`, expiresAt: time.now() + 30000, accepted: true };
  });
  await f.start(); f.controller.selectIdentity("work"); await flush();
  if (!["status", "frame", "acquire"].includes(operation)) { await f.controller.acquire(); await f.time.tick(250); }
  wrong = true;
  if (["status", "frame"].includes(operation)) { await f.time.tick(1000); assert.equal(f.controller.getState().disposed, true); }
  else if (operation === "renew") { await f.time.tick(RENEW_INTERVAL); assert.equal(f.controller.getState().held, false); }
  else assert.equal(await (operation === "input" ? f.controller.input({ action: "reload" }) : f.controller[operation]()), false);
  assert.equal(f.controller.getState().canInput, false); f.controller.dispose();
});

test("mounted identity selector clears pixels, references, URL and drafts; selection is pane-local", async () => {
  const doc = { createElement: tag => new FakeElement(tag, doc) }, root = new FakeElement("div", doc);
  const pending = deferred(); let block = false;
  const f = identityFixture((path, opts, _time, identity) => block && identity === "work" && !opts.body && path.includes("/frame") ? pending.promise : undefined);
  const mounted = mountBrowserPanel(root, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time }); await flush();
  const all = el => [el, ...el.children.flatMap(all)], nodes = all(root);
  const selector = nodes.find(n => n.attributes["aria-label"] === "Browser identity");
  const image = nodes.find(n => n.tag === "img"), refs = nodes.find(n => n.attributes["aria-label"] === "Accessibility reference");
  assert.deepEqual(selector.children.map(n => n.value), ["default", "work"]);
  const button = name => nodes.find(n => n.tag === "button" && n.textContent === name);
  button("Take control").listeners.click(); await flush(); await f.time.tick(250);
  assert.equal(selector.disabled, true); selector.value = "work"; selector.listeners.change(); assert.equal(selector.value, "default");
  for (const n of nodes.filter(n => ["input", "textarea"].includes(n.tag))) n.value = "private old draft";
  button("Release control").listeners.click(); await flush();
  block = true; selector.value = "work"; selector.listeners.change(); await flush();
  assert.equal(image.hidden, true); assert.equal(image.src, ""); assert.equal(refs.value, "");
  assert.ok(nodes.filter(n => ["input", "textarea"].includes(n.tag)).every(n => n.value !== "private old draft"));
  assert.equal(nodes.find(n => n.attributes["aria-label"] === "Browser URL").value, "");
  assert.equal(f.mutations("release")[0].body.identity, "default");
  pending.resolve({ ...frame(f.time.now()), identity: "work", browserSessionId: "browser-work", url: "https://work.test/" }); await flush();
  assert.equal(image.hidden, false); assert.equal(selector.value, "work");
  assert.equal(f.mutations("acquire").length, 1, "switch does not reuse or acquire a lease");
  const otherRoot = new FakeElement("div", doc);
  const other = mountBrowserPanel(otherRoot, { sessionId: "session/old", nativeSessionId: "native-old", request: f.request, ...f.time }); await flush();
  assert.equal(all(otherRoot).find(n => n.attributes["aria-label"] === "Browser identity").value, "default");
  other.dispose(); mounted.dispose(); assert.equal(f.time.size, 0);
});

test("old poll finalizers cannot disturb a new identity's pending poll", async () => {
  const old = deferred(), current = deferred(); let block = false;
  const f = identityFixture((path, opts, _time, identity) => {
    if (block && !opts.body && path.includes("/frame")) return identity === "default" ? old.promise : current.promise;
  });
  await f.start(); block = true; await f.time.tick(1000);
  f.controller.selectIdentity("work"); await flush();
  const calls = f.calls.length;
  old.reject(new Error("old identity went offline")); await flush(); await f.time.tick(10000);
  assert.equal(f.calls.length, calls, "old finalizer must not start overlapping new reads");
  assert.equal(f.controller.getState().disposed, false);
  assert.equal(f.controller.getState().frame, null);
  current.resolve({ ...frame(f.time.now()), identity: "work", browserSessionId: "browser-work" }); await flush();
  assert.equal(f.controller.getState().frame.identity, "work");
  f.controller.dispose(); assert.equal(f.time.size, 0);
});

test("late named acquisition after disposal releases only its captured identity and native binding", async () => {
  const pending = deferred();
  const f = identityFixture((_path, opts) => opts.body?.operation === "acquire" ? pending.promise : undefined);
  await f.start(); f.controller.selectIdentity("work"); await flush();
  const acquiring = f.controller.acquire(); f.controller.dispose();
  const count = f.changes.length;
  pending.resolve({ ...binding, identity: "work", browserSessionId: "browser-work", leaseId: "late-work", serverTime: f.time.now(), expiresAt: f.time.now() + 30000 });
  assert.equal(await acquiring, false); assert.equal(f.changes.length, count);
  const release = f.mutations("release"); assert.equal(release.length, 1);
  assert.equal(release[0].nativeSessionId, "native-old");
  assert.deepEqual(release[0].body, { identity: "work", operation: "release", browserSessionId: "browser-work", leaseId: "late-work" });
  assert.equal(f.time.size, 0);
});
