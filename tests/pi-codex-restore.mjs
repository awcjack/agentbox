// Offline real-process regression: model resolution happens BEFORE session_start.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
assert.ok(root, "usage: node tests/pi-codex-restore.mjs <pi package directory>");
const { FileModelsStore } = await import(pathToFileURL(`${root}/dist/core/models-store.js`));
const { builtinProviders } = await import(pathToFileURL(`${root}/node_modules/@earendil-works/pi-ai/dist/providers/all.js`));
const extension = new URL("../extensions/pi-codex-accounts.ts", import.meta.url).pathname;
const directory = await mkdtemp(join(tmpdir(), "pi-codex-restore-"));
async function state(args, updateCatalog, command) {
  const child = spawn(process.execPath, [`${root}/dist/cli.js`, "--mode", "rpc", "--offline",
    "--no-extensions", "-e", extension, "--no-skills", "--no-prompt-templates",
    "--no-themes", "--no-context-files", "--no-tools", ...args], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: directory,
      PI_CODING_AGENT_DIR: directory, PI_OFFLINE: "1", PI_TELEMETRY: "0",
      // Exercise both managed provider registrations. Reading catalogs and
      // restoring a selection must not require a working login socket.
      PI_AGENTBOX_RPC: "1", PI_RPC_CODEX_AUTH_SOCKET: join(directory, "unused.sock") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "", stderr = "", timer, initialState, initialModels, awaitingRefresh = false;
  const events = [];
  let commandResponse;
  const readState = () => child.stdin.write(JSON.stringify({ id: "state", type: "get_state" }) + "\n");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`RPC timeout: ${stderr}`)), 15_000);
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`RPC exited ${code}: ${stderr}`)));
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const lines = output.split("\n"); output = lines.pop();
        for (const line of lines) {
          let record;
          try { record = JSON.parse(line); } catch { events.push(line); continue; }
          if (record.type === "extension_error") events.push(record);
          if (record.id === "command" && record.type === "response") {
            commandResponse = record;
            readState();
          }
          if (record.id === "state") initialState = record;
          if (record.id === "models") initialModels = record;
          if (record.id === "refreshed") {
            resolve({ ...initialState, initialModels, refreshedModels: record, diagnostics: { stderr, events, args } });
          } else if (initialState && initialModels && !awaitingRefresh) {
            if (updateCatalog) {
              awaitingRefresh = true;
              const update = updateCatalog;
              updateCatalog = undefined;
              Promise.resolve().then(update).then(() => {
                child.stdin.write(JSON.stringify({ id: "refreshed", type: "get_available_models", refresh: true }) + "\n");
              }).catch(reject);
            } else resolve({ ...initialState, initialModels, commandResponse, diagnostics: { stderr, events, args } });
          }
        }
      });
      // Queue the web model-picker request before startup finishes; checking only
      // get_state misses a catalog that is temporarily missing an authenticated alias.
      child.stdin.write(JSON.stringify({ id: "models", type: "get_available_models" }) + "\n");
      if (command) child.stdin.write(JSON.stringify({ id: "command", ...command }) + "\n");
      else readState();
    });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      // Let Pi finish file-lock cleanup before the next independent process.
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      try { await exited; } finally { clearTimeout(kill); }
    }
  }
}
const expect = (result, provider, id) => {
  assert.deepEqual(result.diagnostics.events, [], JSON.stringify(result.diagnostics));
  assert.equal(result.success, true, JSON.stringify(result.diagnostics));
  assert.equal(result.data.model?.provider, provider, `real RPC state for ${id}: ${JSON.stringify(result.diagnostics)}`);
  assert.equal(result.data.model.id, id);
  if (id === "gpt-6.3-astra") assert.equal(result.data.contextLimits.maxTokens, 872000);
  if (id === "remote-codex-fixture") assert.equal(result.data.contextLimits, undefined);
  assert.equal(result.initialModels.success, true, JSON.stringify(result.diagnostics));
  for (const account of ["openai-codex", "codex-work"]) {
    assert.ok(result.initialModels.data.models.some((model) => model.provider === account && model.id === id),
      `${account}/${id} must appear in the first web model-picker response: ${JSON.stringify(result.diagnostics)}`);
  }
};
try {
  const astra = "gpt-6.3-astra";
  const builtins = builtinProviders();
  for (const id of ["openai", "openai-codex"]) {
    const model = builtins.find((provider) => provider.id === id)?.getModels().find((model) => model.id === astra);
    assert.ok(model, `Missing bundled ${id}/${astra}`);
    assert.equal(model.thinkingLevelMap?.off, null, `${id}/${astra} must not offer thinking off`);
  }
  const native = builtins.find((provider) => provider.id === "openai-codex");
  const remote = { ...native.getModels()[0], id: "remote-codex-fixture", name: "Remote fixture" };
  await new FileModelsStore(join(directory, "models-store.json")).write(native.id, {
    models: [remote], checkedAt: Date.now(), lastModified: Date.now() + 86_400_000,
  });
  await writeFile(join(directory, "models.json"), JSON.stringify({ providers: {
    [native.id]: { models: [{ id: "configured-codex", reasoning: true }] },
  } }));
  const credential = (account) => ({ type: "oauth", access: `fake.${Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: account },
  })).toString("base64url")}.test`, refresh: "unused", expires: Date.now() + 3_600_000 });
  await writeFile(join(directory, "auth.json"), JSON.stringify({
    "codex-work": credential("work"), "openai-codex": credential("personal"),
  }));
  // Deterministic regression for the Pi package patch. Startup must batch both
  // registration APIs before its one awaited refresh, not launch background
  // refreshes which may invalidate that refresh's auth-availability publication.
  const { ModelRuntime, SettingsManager, createAgentSessionServices } = await import(pathToFileURL(`${root}/dist/index.js`));
  const { InMemoryCredentialStore } = await import(pathToFileURL(`${root}/node_modules/@earendil-works/pi-ai/dist/index.js`));
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("codex-work", async () => credential("work"));
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
  const refresh = runtime.refresh.bind(runtime);
  let refreshCalls = 0;
  runtime.refresh = (...args) => { refreshCalls++; return refresh(...args); };
  await createAgentSessionServices({
    cwd: directory, agentDir: directory, modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [(pi) => {
        pi.registerProvider({ ...native, id: "codex-work",
          getModels: () => native.getModels().map((model) => ({ ...model, provider: "codex-work" })) });
        pi.registerProvider("startup-legacy", {
          baseUrl: "https://example.invalid", api: "openai-completions", apiKey: "unused-offline-fixture",
          models: [{ ...remote, id: "legacy-fixture" }],
        });
      }],
    },
  });
  assert.equal(refreshCalls, 1, "startup must have exactly one awaited refresh, no detached registration refreshes");
  assert.equal(runtime.hasConfiguredAuth("codex-work"), true);
  assert.equal(runtime.hasConfiguredAuth("startup-legacy"), true);
  assert.ok(runtime.getModel("codex-work", "gpt-6.1-sol"));
  assert.ok(runtime.getModel("startup-legacy", "legacy-fixture"));
  const settings = (provider, model) => writeFile(join(directory, "settings.json"), JSON.stringify({
    defaultProvider: provider, defaultModel: model,
  }));
  await settings(native.id, "gpt-6.1-sol");
  const history = join(directory, "history");
  await mkdir(history);
  // A successful window change must survive process exit even before the first prompt.
  const freshId = randomUUID();
  const freshArgs = ["--session-dir", history, "--provider", "codex-work", "--model", astra];
  await state([...freshArgs, "--session-id", randomUUID()]);
  assert.deepEqual(await readdir(history), [], "untouched sessions stay ephemeral");
  const freshWindow = { type: "set_context_window", provider: "codex-work", modelId: astra, tokens: 872000 };
  const fresh = await state([...freshArgs, "--session-id", freshId], undefined, freshWindow);
  assert.equal(fresh.commandResponse.success, true, fresh.commandResponse.error);
  const files = await readdir(history);
  assert.equal(files.length, 1, "explicit context choice creates resumable history before the first prompt");
  const resumeFresh = ["--session", join(history, files[0])];
  for (let restart = 0; restart < 2; restart++) {
    const reopened = await state(resumeFresh);
    expect(reopened, "codex-work", astra);
    assert.equal(reopened.data.sessionId, freshId);
    assert.equal(reopened.data.messageCount, 0);
    assert.equal(reopened.data.model.contextWindow, freshWindow.tokens);
  }
  const other = await state([...freshArgs, "--session-id", randomUUID()]);
  assert.equal(other.data.model.contextWindow, other.data.contextLimits.defaultTokens);
  const resetFresh = await state(resumeFresh, undefined, { ...freshWindow, tokens: null });
  assert.equal(resetFresh.commandResponse.success, true);
  assert.equal((await state(resumeFresh)).data.model.contextWindow, fresh.data.contextLimits.defaultTokens);
  const sessionPath = join(directory, "history", "resume.jsonl");
  const timestamp = new Date().toISOString();
  for (const modelId of ["gpt-6.1-sol", remote.id, "configured-codex"]) {
    await writeFile(sessionPath, [
      { type: "session", version: 3, id: "11111111-1111-4111-8111-111111111111", cwd: directory, timestamp },
      { type: "model_change", id: "00000001", parentId: null, timestamp, provider: "codex-work", modelId },
      { type: "thinking_level_change", id: "00000002", parentId: "00000001", timestamp, thinkingLevel: "high" },
      { type: "message", id: "00000003", parentId: "00000002", timestamp,
        message: { role: "user", content: "Offline restoration fixture", timestamp: Date.now() } },
      { type: "message", id: "00000004", parentId: "00000003", timestamp,
        message: { role: "assistant", provider: "codex-work", model: modelId, api: "openai-codex-responses",
          content: [{ type: "text", text: "Fixture answer" }], stopReason: "stop", timestamp: Date.now(),
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    if (modelId === "gpt-6.1-sol") {
      const setWindow = (tokens) => state(["--session", sessionPath], undefined,
        { type: "set_context_window", provider: "codex-work", modelId, tokens });
      const changed = await setWindow(612345);
      assert.equal(changed.commandResponse.success, true, changed.commandResponse.error);
      assert.equal(changed.data.model.contextWindow, 612345);
      assert.equal(changed.data.contextLimits.defaultTokens, 500000);
      assert.equal(changed.initialModels.data.models.find((m) => m.provider === "codex-work" && m.id === modelId).contextWindow, 500000);
      // Provider registration after startup rebinds even unrelated models to the catalog.
      const register = join(directory, "register.ts");
      await writeFile(register, `export default function(pi) {
        pi.registerCommand("refresh-fixture", { handler: async () => {
          pi.registerProvider("late-fixture", {
            baseUrl: "https://example.invalid", api: "openai-completions", apiKey: "unused-offline-fixture",
            models: [{ id: "late", name: "Late fixture" }],
          });
        } });
      }`);
      const refreshed = await state(["--session", sessionPath, "-e", register], undefined,
        { type: "prompt", message: "/refresh-fixture" });
      assert.equal(refreshed.commandResponse.data?.disposition, "handled", JSON.stringify(refreshed.diagnostics));
      assert.equal(refreshed.data.model.contextWindow, 612345, "late provider registration preserves the resumed window");
      const rejected = await setWindow(872001);
      assert.equal(rejected.commandResponse.success, false);
      assert.equal(rejected.data.model.contextWindow, 612345, "resume restores only the validated choice");
      const reset = await setWindow(null);
      assert.equal(reset.commandResponse.success, true);
      assert.equal(reset.data.model.contextWindow, 500000);
    }
    // Two independent restarts must both restore the alias rather than the default account.
    for (let restart = 0; restart < 2; restart++) {
      const result = await state(["--session", sessionPath]);
      expect(result, "codex-work", modelId);
      assert.equal(result.data.sessionId, "11111111-1111-4111-8111-111111111111");
      assert.equal(result.data.messageCount, 2);
      if (modelId === "gpt-6.1-sol") assert.equal(result.data.model.contextWindow, 500000);
      assert.equal(result.data.thinkingLevel, "high");
    }
  }
  expect(await state(["--session", sessionPath, "--provider", native.id, "--model", "gpt-6.1-sol"]), native.id, "gpt-6.1-sol");
  expect(await state(["--no-session", "--provider", "codex-work", "--model", remote.id]), "codex-work", remote.id);
  expect(await state(["--no-session", "--provider", "codex-work", "--model", astra]), "codex-work", astra);
  for (const modelId of ["gpt-6.1-sol", remote.id, "configured-codex"]) {
    await settings("codex-work", modelId);
    // The web supervisor creates persistent sessions with --session-id. Exercise
    // simultaneous cold starts as well as the no-session CLI path, offline.
    expect(await state(["--no-session"]), "codex-work", modelId);
    const fresh = await Promise.all([0, 1, 2].map(() => state(["--session-id", randomUUID()])));
    for (const result of fresh) expect(result, "codex-work", modelId);
  }
  const added = { ...remote, id: "published-after-web-start", name: "New published model" };
  const live = await state(["--no-session"], () => new FileModelsStore(join(directory, "models-store.json")).write(native.id, {
    models: [remote, added], checkedAt: Date.now(), lastModified: Date.now() + 86_400_000,
  }));
  assert.equal(live.refreshedModels.success, true);
  for (const provider of [native.id, "codex-work"]) {
    assert.ok(!live.initialModels.data.models.some((model) => model.provider === provider && model.id === added.id));
    assert.ok(live.refreshedModels.data.models.some((model) => model.provider === provider && model.id === added.id),
      `${provider}: web catalog read must reload models published after process startup`);
  }
  console.log("Codex real RPC: live catalog refresh, bundled/cached/configured alias restoration, repeated restart, thinking, explicit override, concurrent fresh sessions, first web model catalog and deterministic startup refresh barrier passed");
} finally {
  await rm(directory, { recursive: true, force: true });
}
