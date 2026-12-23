import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRuntime } from "../runtime.mjs";

const token = "browser-identity-test-only";
const identities = [{ name: "default", ready: false }, { name: "work", ready: true }];
const base = (nativeSessionId, identity = "default") => ({ version: 1, nativeSessionId, identity, browserSessionId: `browser-${identity}` });
function result(native, identity, operation) {
  const binding = base(native, identity);
  if (operation === "status") return { ...binding, identities, available: true, ready: identity === "work", ownership: "tab", capabilities: { liveView: true, takeover: true }, control: { mode: "agent" } };
  if (operation === "frame") return { ...binding, frameId: "frame-one", createdAt: 100, width: 1280, height: 720, mimeType: "image/jpeg", data: "/9j/AA==", refs: [], control: { mode: "agent" } };
  return { ...binding, accepted: true, leaseId: "lease-one", expiresAt: 30000 };
}
async function fixture(t, handler, evidence = false) {
  const runtime = createRuntime({ browser: { enable: evidence, recording: evidence }, piRpcApi: {
    host: "127.0.0.1", port: 0, executable: "/bin/pi", allowedOrigins: ["https://client.example"],
    auth: { tokens: [{ sha256: createHash("sha256").update(token).digest("hex"), scopes: ["*"] }] },
    profiles: { default: { cwd: "/workspace" } }, limits: { shutdownGraceMs: 10, killGraceMs: 10 },
  } }, {
    realpath: () => "/nix/store/00000000000000000000000000000000-pi/bin/pi",
    spawn() {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { queueMicrotask(() => child.emit("exit", 0, null)); return true; };
      return child;
    },
  });
  t.after(() => runtime.close());
  const address = await runtime.listen(), url = `http://127.0.0.1:${address.port}`;
  async function http(path, body, native) {
    const response = await fetch(url + path, { method: body ? "POST" : "GET", headers: {
      Authorization: `Bearer ${token}`, Origin: "https://client.example", "Content-Type": "application/json",
      ...(native ? { "X-Pi-Session-Id": native } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  }
  const created = await http("/v1/sessions", evidence ? { verificationEvidence: true } : {}), id = created.body.session.id;
  let closed = false;
  const calls = [];
  runtime.sessions.get(id).browserChannel = {
    get closed() { return closed; }, close() { closed = true; },
    async request(native, operation, payload, principal) {
      calls.push({ native, operation, payload, principal });
      return handler ? handler(native, payload.identity, operation) : result(native, payload.identity, operation);
    },
  };
  return { calls, get closed() { return closed; }, http: (suffix = "", body) => http(`/v1/sessions/${id}/browser${suffix}`, body, id) };
}

test("HTTP identities route every operation and retain strict bindings", async t => {
  const f = await fixture(t);
  for (const identity of ["default", "work"]) {
    for (const suffix of ["", "/frame"]) {
      const response = await f.http(`${suffix}?identity=${identity}`);
      assert.equal(response.status, 200); assert.equal(response.body.identity, identity);
      assert.equal(f.calls.at(-1).payload.identity, identity);
      if (!suffix) assert.deepEqual(response.body.identities, identities);
    }
    for (const operation of ["acquire", "renew", "release", "input"]) {
      const body = { identity, operation, browserSessionId: `browser-${identity}`,
        ...(operation !== "acquire" ? { leaseId: "lease-one" } : {}),
        ...(operation === "input" ? { frameId: "frame-one", request: { action: "reload" } } : {}) };
      const response = await f.http("/control", body);
      assert.equal(response.status, 200); assert.equal(response.body.identity, identity);
      assert.deepEqual(f.calls.at(-1).payload, Object.fromEntries(Object.entries(body).filter(([key]) => key !== "operation")));
    }
  }
  assert.ok(f.calls.every(call => call.principal === f.calls[0].principal && call.native === f.calls[0].native));
});

test("HTTP frames expose only public tab fields and tab changes require a frame-bound control input", async t => {
  const tabs = [{ tabId: "t1", title: "Open", active: true }, { tabId: "t3", title: "Popup", active: false }];
  const f = await fixture(t, (native, identity, operation) => ({ ...result(native, identity, operation), tabs: tabs.map(t => ({ ...t, targetId: "private", openerId: "private" })) }));
  assert.deepEqual((await f.http("/frame?identity=work")).body.tabs, tabs);
  const body = { identity: "work", browserSessionId: "browser-work", operation: "input", leaseId: "lease-one", frameId: "frame-one" };
  for (const request of [{ action: "tab_new" }, { action: "tab_switch", tabId: "t3" }, { action: "tab_close", tabId: "t1" }]) {
    assert.equal((await f.http("/control", { ...body, request })).status, 200);
    assert.deepEqual(f.calls.at(-1).payload.request, request);
  }
  for (const request of [{ action: "tab_list" }, { action: "tab_new", url: "http://example.test" }, { action: "tab_close" }, { action: "tab_switch", tabId: "--cdp" }, { action: "tab_close", tabId: "t01" }]) {
    assert.equal((await f.http("/control", { ...body, request })).status, 400);
  }
  assert.equal(f.calls.length, 4);
  tabs[1].active = true;
  assert.equal((await f.http("/frame?identity=work")).status, 502);
});

test("status projects the active recording across identities, without exposing target internals", async t => {
  const f = await fixture(t, (native, identity, op) => {
    const status = result(native, identity, op);
    return { ...status, capabilities: { ...status.capabilities, evidence: 1 }, recording: "work", target: "private" };
  }, true);
  const status = await f.http();
  assert.equal(status.body.recording, "work");
  assert.equal(status.body.capabilities.evidence, 1);
  assert.equal(status.body.target, undefined);
});

test("HTTP empty identity inputs normalize to default for every operation", async t => {
  const f = await fixture(t);
  const initial = await f.http();
  for (const suffix of ["?identity=", "/frame?identity="]) {
    const response = await f.http(suffix);
    assert.equal(response.status, 200);
    assert.equal(response.body.identity, "default");
    assert.equal(response.body.browserSessionId, initial.body.browserSessionId);
    assert.deepEqual(f.calls.at(-1).payload, { identity: "default" });
    if (suffix === "?identity=") assert.deepEqual(response.body.identities, identities);
  }
  for (const operation of ["acquire", "renew", "release", "input"]) {
    const body = { identity: "", operation, browserSessionId: initial.body.browserSessionId,
      ...(operation !== "acquire" ? { leaseId: "lease-one" } : {}),
      ...(operation === "input" ? { frameId: "frame-one", request: { action: "reload" } } : {}) };
    const response = await f.http("/control", body);
    assert.equal(response.status, 200); assert.equal(response.body.identity, "default");
    assert.equal(f.calls.at(-1).payload.identity, "default");
  }
  assert.equal((await f.http("?identity=&identity=default")).status, 400);
});

test("HTTP rejects malformed or misplaced identities before private dispatch", async t => {
  const f = await fixture(t);
  for (const identity of [" ", "\t", "Work", "1work", "a".repeat(33), "work/other"]) {
    for (const suffix of ["", "/frame"]) assert.equal((await f.http(`${suffix}?identity=${encodeURIComponent(identity)}`)).body.error.code, "invalid_browser_request");
    assert.equal((await f.http("/control", { identity, operation: "acquire", browserSessionId: "browser-work" })).status, 400);
  }
  assert.equal((await f.http("?identity=work&identity=default")).status, 400);
  assert.equal((await f.http("/control?identity=work", { operation: "acquire", browserSessionId: "browser-work" })).status, 400);
  assert.equal((await f.http("/control", { operation: "input", browserSessionId: "browser-work", leaseId: "lease-one", frameId: "frame-one", request: { action: "reload", identity: "work" } })).status, 400);
  assert.equal((await f.http("/control", { identity: null, operation: "acquire", browserSessionId: "browser-work" })).status, 400);
  assert.equal(f.calls.length, 0);
});

for (const operation of ["status", "frame", "acquire", "renew", "release", "input"]) {
  for (const identity of [undefined, "", "default", "other"]) test(`HTTP fails closed on ${operation} identity mismatch ${identity}`, async t => {
    const f = await fixture(t, (native, _identity, op) => ({ ...result(native, "work", op), identity }));
    const suffix = operation === "status" ? "?identity=work" : operation === "frame" ? "/frame?identity=work" : "/control";
    const body = ["status", "frame"].includes(operation) ? undefined : { identity: "work", operation, browserSessionId: "browser-work",
      ...(operation !== "acquire" ? { leaseId: "lease-one" } : {}), ...(operation === "input" ? { frameId: "frame-one", request: { action: "reload" } } : {}) };
    assert.equal((await f.http(suffix, body)).status, 502); assert.equal(f.closed, true);
  });
}

test("HTTP old default responses normalize without creating named identities", async t => {
  const f = await fixture(t, (native, identity, operation) => {
    const response = result(native, identity, operation); delete response.identity; delete response.identities; return response;
  });
  const status = await f.http();
  assert.equal(status.status, 200); assert.equal(status.body.identity, "default");
  assert.deepEqual(status.body.identities, [{ name: "default", ready: false }]);
  assert.equal(f.calls[0].payload.identity, "default");
  assert.equal((await f.http("/frame")).status, 200);
  assert.equal((await f.http("/control", { operation: "acquire", browserSessionId: "browser-default" })).status, 200);
});

for (const inventory of [[], [{ name: "default", ready: false }, { name: "", ready: true }], [{ name: "work", ready: true }], [...identities, identities[0]], [{ name: "default", ready: false }, { name: "work", ready: false }], [...identities, { name: "Bad", ready: true }], Array.from({ length: 9 }, (_, i) => ({ name: i ? `id${i}` : "default", ready: false }))]) {
  test("HTTP rejects malformed identity inventories", async t => {
    const f = await fixture(t, (native, identity, operation) => ({ ...result(native, identity, operation), identities: inventory }));
    assert.equal((await f.http("?identity=work")).status, 502); assert.equal(f.closed, true);
  });
}

test("unknown identity errors remain bounded and do not close the channel", async t => {
  const f = await fixture(t, () => { throw Object.assign(new Error("private details"), { code: "invalid_browser_request" }); });
  const response = await f.http("?identity=unknown");
  assert.equal(response.status, 400); assert.equal(response.body.error.code, "invalid_browser_request");
  assert.equal(f.closed, false); assert.doesNotMatch(JSON.stringify(response.body), /private details/);
});
