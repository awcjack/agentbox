import assert from "node:assert/strict";
import test from "node:test";
import { mountBrowserIdleSettings } from "./browser-idle-settings.mjs";

function fixture(request) {
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: "", addEventListener(_, fn) { this.fire = fn; } });
    return nodes.get(id);
  };
  return { $, ...mountBrowserIdleSettings($, { request, onUnauthorized: () => assert.fail("unexpected auth failure") }) };
}

const managed = { idleTimeoutMs: null, managedIdleTimeoutMs: 1_800_000, canWrite: true };

test("global editor loads, validates, saves custom and disabled values, and resets to managed", async () => {
  const writes = [];
  const f = fixture(async (path, options) => {
    assert.equal(path, "/v1/browser/settings");
    if (!options.method) return managed;
    assert.equal(options.method, "PUT");
    writes.push(options.body);
    return { ...managed, ...options.body };
  });
  await f.open();
  const mode = f.$("browser-idle-mode"), seconds = f.$("browser-idle-seconds"), save = f.$("save-browser-idle-timeout");
  assert.equal(mode.value, "managed");
  assert.equal(f.$("browser-idle-managed").textContent, "Managed default: 1800 seconds.");
  assert.equal(save.disabled, true);
  mode.value = "custom"; mode.fire();
  assert.equal(f.$("browser-idle-custom").hidden, false);
  for (const value of ["", "0", "9.999", "3600.001", "12.0001", "1e2"]) {
    seconds.value = value; seconds.fire();
    assert.equal(save.disabled, true);
    await save.fire();
  }
  seconds.value = "20.001"; seconds.fire();
  assert.equal(save.disabled, false);
  await save.fire();
  assert.equal(seconds.value, "20.001");
  assert.match(f.$("browser-idle-status").textContent, /Pi RPC processes started after/);
  mode.value = "disabled"; mode.fire();
  assert.equal(f.$("browser-idle-custom").hidden, true);
  await save.fire();
  mode.value = "managed"; mode.fire();
  await save.fire();
  assert.deepEqual(writes, [{ idleTimeoutMs: 20_001 }, { idleTimeoutMs: 0 }, { idleTimeoutMs: null }]);
});

test("read-only tokens cannot submit and a closed editor ignores stale loads", async () => {
  let resolve;
  const f = fixture((_, { method }) => {
    assert.equal(method, undefined);
    return new Promise((done) => { resolve = done; });
  });
  const first = f.open();
  f.close();
  resolve(managed);
  await first;
  const mode = f.$("browser-idle-mode"), save = f.$("save-browser-idle-timeout");
  assert.equal(mode.disabled, true);
  const second = f.open();
  resolve({ ...managed, idleTimeoutMs: 0, canWrite: false });
  await second;
  assert.equal(mode.value, "disabled");
  assert.equal(mode.disabled, true);
  assert.match(f.$("browser-idle-status").textContent, /cannot change/);
  mode.value = "managed"; mode.fire();
  assert.equal(save.disabled, true);
  await save.fire();
});
