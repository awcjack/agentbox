import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { mkdirSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createFileDefaultsStore } from "../defaults-store.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createRuntime } from "../runtime.mjs";

// Real RPC processes, isolated settings and fake auth; never prompts an LLM.
const executable = process.env.PI_DEFAULT_MODEL_TEST_EXECUTABLE;
for (const sandboxed of [false, true]) {
test(`saved defaults survive live selections and restore in new ${sandboxed ? "private-config" : "direct"} web sessions`, { skip: !executable, timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-default-model-"));
  const agentDir = join(root, "agent"), sessionDir = join(root, "sessions"), cwd = join(root, "project");
  await mkdir(cwd);
  await mkdir(agentDir);
  await mkdir(sessionDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(agentDir, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4o-mini", defaultThinkingLevel: "high", theme: "light" }));
  // Auto availability must not gate model defaults.
  const policy = join(root, "policy.json");
  await writeFile(policy, JSON.stringify({ version: 1, defaultDecision: "ask", rules: [], auto: { enable: false } }));
  const token = randomUUID();
  const profile = {
    cwd, sessionDir,
    args: ["--offline", "--no-extensions", "-e", new URL("../../extensions/pi-policy.ts", import.meta.url).pathname,
      "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-tools"],
    env: { PI_CODING_AGENT_DIR: agentDir, PI_POLICY_CONFIG: policy, PI_TELEMETRY: "0", OPENAI_API_KEY: "unused-offline-test", ANTHROPIC_API_KEY: "unused-offline-test" },
  };
  const runtime = createRuntime({ piRpcApi: {
    executable, host: "127.0.0.1", port: 0,
    sandbox: { enable: sandboxed, executable: "/bin/bwrap" },
    auth: { tokens: [{ sha256: createHash("sha256").update(token).digest("hex"), scopes: ["*"] }] },
    profiles: { test: profile, explicit: { ...profile, sessionDir: join(root, "explicit-sessions"), args: [...profile.args, "--provider", "openai", "--model", "gpt-4o-mini"] } },
    limits: { commandTimeoutMs: 15_000, shutdownGraceMs: 1000, killGraceMs: 1000 },
  } }, {
    // Run the exact trusted sandbox bootstrap with isolated fixture seeds. This
    // reproduces disposable settings without requiring privileged bwrap mounts.
    spawn: (file, args, options) => {
      if (!sandboxed) return spawn(file, args, options);
      const command = args.slice(args.indexOf("--") + 1);
      const privateAgent = join(root, `private-${randomUUID()}`);
      mkdirSync(privateAgent);
      command[5] = agentDir;
      command[6] = privateAgent;
      return spawn(command[0], command.slice(1), options);
    },
    postRoot: join(root, "post"),
    realpath: path => path === "/bin/bwrap" ? "/nix/store/00000000000000000000000000000000-bwrap/bin/bwrap" : realpathSync(path),
    defaultsStore: async () => {
      const sdk = await import(pathToFileURL(join(dirname(dirname(realpathSync(executable))), "lib/node_modules/pi-monorepo/dist/index.js")).href);
      return createFileDefaultsStore(cwd, async () => ({ ...sdk, getAgentDir: () => agentDir }));
    },
  });
  t.after(() => runtime.close());
  const address = await runtime.listen();
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const create = async (body = {}) => (await request("/v1/sessions", { profile: "test", ...body })).session;
  const rpc = async (session, body) => {
    const value = await request(`/v1/sessions/${session.id}/rpc`, body);
    assert.equal(value.success, true, JSON.stringify(value));
    return value.data;
  };
  const model = async session => {
    const { model } = await rpc(session, { type: "get_state" });
    return { provider: model.provider, model: model.id };
  };
  const saved = { provider: "anthropic", model: "claude-sonnet-4-6" };
  const temporary = { provider: "openai", model: "gpt-4o-mini" };
  const first = await create();
  assert.deepEqual(await model(first), temporary);
  // One Settings save persists all defaults without changing live state.
  await rpc(first, { type: "prompt", message: `/agentbox-defaults save ${saved.provider}/${saved.model} high off` });
  assert.deepEqual(await model(first), temporary);
  assert.deepEqual(JSON.parse(await readFile(settingsPath)).agentboxDefaultModel, saved);
  const metadata = (await request(`/v1/sessions/${first.id}`)).session;
  assert.deepEqual(metadata.defaultModel, { scope: "global", model: { provider: saved.provider, id: saved.model }, thinkingLevel: "high", auto: false });
  // Save default thinking without changing this non-reasoning live session.
  await rpc(first, { type: "prompt", message: `/agentbox-defaults save ${saved.provider}/${saved.model} low off` });
  assert.equal((await rpc(first, { type: "get_state" })).thinkingLevel, "off");
  assert.equal(JSON.parse(await readFile(settingsPath)).agentboxDefaultThinkingLevel, "low");
  assert.equal((await request(`/v1/sessions/${first.id}`)).session.defaultModel.thinkingLevel, "low");
  // The supervisor must not authorize host-wide auto via descriptor access.
  // Declining the real extension dialog leaves every saved field unchanged.
  const pendingSave = rpc(first, { type: "prompt", message: `/agentbox-defaults save ${temporary.provider}/${temporary.model} high on` });
  let confirmation;
  const deadline = Date.now() + 5000;
  while (!confirmation) {
    confirmation = (await request(`/v1/sessions/${first.id}`)).session.pendingUi.find(item => item.method === "confirm");
    if (!confirmation) {
      assert.ok(Date.now() < deadline, "defaults confirmation is available");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  assert.match(confirmation.message, /broad authorization/);
  await request(`/v1/sessions/${first.id}/ui`, { id: confirmation.id, confirmed: false });
  await pendingSave;
  assert.deepEqual(JSON.parse(await readFile(settingsPath)).agentboxDefaultModel, saved);
  assert.equal(JSON.parse(await readFile(settingsPath)).agentboxDefaultThinkingLevel, "low");
  assert.equal(JSON.parse(await readFile(settingsPath)).agentboxAutoDefault, false);
  await rpc(first, { type: "set_model", provider: saved.provider, modelId: saved.model });
  await rpc(first, { type: "set_thinking_level", level: "high" });
  // Legacy per-setting commands remain available to CLI users.
  await rpc(first, { type: "prompt", message: "/agentbox-defaults model current" });
  assert.deepEqual(JSON.parse(await readFile(settingsPath)).agentboxDefaultModel, saved);
  await rpc(first, { type: "set_model", provider: temporary.provider, modelId: temporary.model });
  assert.deepEqual(await model(first), temporary);
  const fresh = await create();
  assert.deepEqual(await model(fresh), saved);
  assert.equal((await rpc(fresh, { type: "get_state" })).thinkingLevel, "low");
  await rpc(fresh, { type: "set_thinking_level", level: "high" });
  // Also restore thinking when the new process initially picks the saved model.
  assert.equal((await rpc(await create(), { type: "get_state" })).thinkingLevel, "low");
  assert.deepEqual(await model(first), temporary); // no mutation of other live sessions
  assert.deepEqual(await model(await create({ profile: "explicit" })), temporary);

  // Resume a conversation: its model must survive regardless of the default.
  const nativeId = randomUUID(), timestamp = new Date().toISOString();
  await writeFile(join(sessionDir, `restore_${nativeId}.jsonl`), [
    { type: "session", version: 3, id: nativeId, cwd, timestamp },
    { type: "model_change", id: "00000001", parentId: null, timestamp, provider: temporary.provider, modelId: temporary.model },
    { type: "thinking_level_change", id: "00000003", parentId: "00000001", timestamp, thinkingLevel: "off" },
    { type: "message", id: "00000002", parentId: "00000003", timestamp, message: { role: "user", content: "saved conversation", timestamp: Date.now() } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const restored = await create({ resume: nativeId });
  assert.deepEqual(await model(restored), temporary);
  assert.equal((await rpc(restored, { type: "get_state" })).thinkingLevel, "off");
  // Supervisor fork/revert restores call set_model, even for an empty prefix.
  const route = `/v1/sessions/${restored.id}/conversation`;
  const snapshot = await request(route);
  const reverted = await request(route, { action: "revert", entryId: "00000002",
    expectedNativeSessionId: snapshot.nativeSessionId, expectedLeafId: snapshot.leafId });
  assert.deepEqual(await model(reverted.session), temporary);
  assert.deepEqual(await model(await create()), saved);
  // Resumed reasoning sessions retain their own level, not the fresh default.
  const reasoningId = randomUUID();
  await writeFile(join(sessionDir, `restore_${reasoningId}.jsonl`), [
    { type: "session", version: 3, id: reasoningId, cwd, timestamp },
    { type: "model_change", id: "00000001", parentId: null, timestamp, provider: saved.provider, modelId: saved.model },
    { type: "thinking_level_change", id: "00000002", parentId: "00000001", timestamp, thinkingLevel: "high" },
    { type: "message", id: "00000003", parentId: "00000002", timestamp, message: { role: "user", content: "saved reasoning conversation", timestamp: Date.now() } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const reasoning = await create({ resume: reasoningId });
  assert.equal((await rpc(reasoning, { type: "get_state" })).thinkingLevel, "high");
  const settings = JSON.parse(await readFile(settingsPath));
  assert.deepEqual(settings.agentboxDefaultModel, saved);
  assert.equal(settings.agentboxDefaultThinkingLevel, "low");
  assert.equal(settings.theme, "light");
});
}
