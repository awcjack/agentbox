import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createPublicCatalog } from "../public-catalog.mjs";

const main = fileURLToPath(new URL("../main.mjs", import.meta.url));

test("public catalog snapshots never block launch, coalesce refreshes and survive failure", async () => {
  let calls = 0, now = 0, release;
  const seed = Buffer.from("{}");
  const catalog = createPublicCatalog(async () => async signal => {
    assert.ok(signal instanceof AbortSignal);
    calls++;
    if (calls === 1) return new Promise(resolve => { release = resolve; });
    throw new Error("unavailable");
  }, () => now);
  assert.equal(catalog.seed(), undefined);
  await setImmediate();
  assert.equal(catalog.seed(), undefined);
  assert.equal(calls, 1);
  release(seed);
  await setImmediate();
  assert.equal(catalog.seed(), seed);
  now += 300_000;
  assert.equal(catalog.seed(), seed);
  await setImmediate();
  assert.equal(catalog.seed(), seed);
  assert.equal(calls, 2);
});

test("entrypoint persists a sanitized startup failure at the configured journal path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-rpc-main-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "invalid.json"), journal = join(root, "logs", "diagnostics.jsonl");
  const privateText = "FAKE_PRIVATE_CONFIGURATION_VALUE";
  await writeFile(config, privateText);
  const result = spawnSync(process.execPath, [main], {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: { HOME: root, PI_AGENTBOX_RUNTIME_CONFIG: config, PI_RPC_DIAGNOSTIC_LOG_FILE: journal },
  });
  assert.equal(result.status, 1, result.stderr);
  const text = await readFile(journal, "utf8");
  const row = JSON.parse(text.trim());
  assert.equal(row.event, "runtime_startup_failed");
  assert.equal(row.hadError, true);
  assert.equal(text.includes(privateText), false);
  assert.equal(text.includes(root), false);
});

test("entrypoint journal failures emit only a fixed warning and preserve normal startup failure handling", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-rpc-main-unavailable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "invalid.json");
  await writeFile(config, "{}");
  const result = spawnSync(process.execPath, [main], {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: { HOME: root, PI_AGENTBOX_RUNTIME_CONFIG: config, PI_RPC_DIAGNOSTIC_LOG_FILE: "relative-path-must-not-be-printed" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /pi-rpc-runtime diagnostic journal unavailable/);
  assert.match(result.stderr, /pi-rpc-runtime startup failed:/);
  assert.equal(result.stderr.includes("relative-path-must-not-be-printed"), false);
});
