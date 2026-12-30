import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { appendFile, chmod, copyFile, link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createConnection, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { serveBrowserChannel } from "../browser-channel.mjs";
import { PostClient } from "../post-client.mjs";
import { createDefaultsClient } from "../defaults-channel.mjs";
import test from "node:test";
import { createRuntime, internals, normalizeConfig } from "../runtime.mjs";
import { createDiagnosticJournal } from "../diagnostics.mjs";

const TOKEN = "correct-horse-battery-staple";
const TOKEN_HASH = createHash("sha256").update(TOKEN).digest("hex");
const ALL_SCOPES = ["profiles:read", "sessions:create", "sessions:read", "sessions:write", "sessions:delete"];
const RESUME_ID = "3d90a428-2ed7-4a53-8aef-b5f5489f0e63";

test("sandbox schema defaults disabled and validates keys, types and paths", () => {
  assert.deepEqual(normalizeConfig(config(), {}).sandbox, {
    enable: false, nixBuilds: false, executable: undefined, readOnlyPaths: [], readWritePaths: [],
    sshAgentSocket: null, sshKnownHostsPath: "/home/agent/.ssh/known_hosts",
  });
  const sandbox = { enable: true, nixBuilds: true, executable: "/bin/bwrap", readOnlyPaths: ["/opt/tools"], readWritePaths: ["/var/cache/tool"], sshAgentSocket: null, sshKnownHostsPath: "/home/agent/.ssh/known_hosts" };
  assert.deepEqual(normalizeConfig(config({ sandbox }), {}).sandbox, sandbox);
  assert.equal(normalizeConfig(config({ sandbox }), { PI_RPC_DISK_CACHES: "1" }).sandbox.diskCaches, true);
  assert.equal(normalizeConfig(config({ sandbox: { enable: true } }), { PI_RPC_SANDBOX_EXECUTABLE: "/bin/bwrap" }).sandbox.executable, "/bin/bwrap");
  for (const [value, pattern] of [
    [null, /must be an object/],
    [{ extra: true }, /unknown key extra/],
    [{ enable: "true" }, /enable must be a boolean/],
    [{ nixBuilds: "true" }, /nixBuilds must be a boolean/],
    [{ nixBuilds: true }, /nixBuilds requires sandbox.enable/],
    [{ enable: false, nixBuilds: true }, /nixBuilds requires sandbox.enable/],
    [{ enable: true }, /executable must be an absolute path/],
    [{ executable: 42 }, /executable must be an absolute path/],
    [{ executable: "bwrap" }, /executable must be an absolute path/],
    [{ sshAgentSocket: "relative" }, /sshAgentSocket must be a normalized absolute path/],
    [{ sshAgentSocket: 42 }, /sshAgentSocket must be a normalized absolute path/],
    [{ sshAgentSocket: "/tmp/../agent.sock" }, /sshAgentSocket must be a normalized absolute path/],
    [{ sshKnownHostsPath: null }, /sshKnownHostsPath must be a normalized absolute path/],
    [{ sshKnownHostsPath: "relative" }, /sshKnownHostsPath must be a normalized absolute path/],
    [{ readOnlyPaths: null }, /must be an array/],
    [{ readWritePaths: "/tmp" }, /must be an array/],
    [{ readOnlyPaths: [42] }, /must be an array/],
    [{ readOnlyPaths: ["relative"] }, /normalized absolute paths/],
    [{ readWritePaths: ["/tmp/../var"] }, /normalized absolute paths/],
    [{ readWritePaths: ["/tmp/\u0000bad"] }, /normalized absolute paths/],
  ]) assert.throws(() => normalizeConfig(config({ sandbox: value }), {}), pattern);
  assert.throws(() => normalizeConfig(config({ sandbox, profiles: { default: { cwd: "/workspace" } } }), {}), /sessionDir must be a normalized absolute path when sandbox is enabled/);
});

test("sandbox accepts normalized session directories for explicit and discovered profiles", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-sandbox-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), sessions = join(root, "sessions");
  await mkdir(join(workspace, "project"), { recursive: true });
  await mkdir(sessions);
  const normalized = normalizeConfig(config({
    sandbox: { enable: true, executable: "/bin/bwrap" },
    profiles: { default: { cwd: workspace, sessionDir: join(sessions, "default") } },
    autoDiscoverProfiles: { enable: true, root: workspace, sessionDirPrefix: sessions },
  }), {});
  assert.deepEqual(normalized.discoveredProfiles, ["project"]);
  assert.equal(normalized.profiles.get("project").sessionDir, join(sessions, "--project--"));
  assert.equal(normalized.sandbox.enable, true);
});

test("SSH forwarding is per-profile, explicit, and requires a sandbox socket", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-ssh-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), sessions = join(root, "sessions");
  await mkdir(join(workspace, "project"), { recursive: true });
  await mkdir(sessions);
  const sandbox = { enable: true, executable: "/bin/bwrap", sshAgentSocket: "/run/dedicated-agent.sock" };
  const profiles = { default: { cwd: workspace, sessionDir: join(sessions, "default"), sshAgentForwarding: false } };
  const cfg = config({ sandbox, profiles,
    autoDiscoverProfiles: { enable: true, root: workspace, sessionDirPrefix: sessions, sshAgentForwarding: true },
  });
  const normalized = normalizeConfig(cfg, {});
  assert.equal(normalized.profiles.get("default").sshAgentForwarding, false);
  assert.equal(normalized.profiles.get("project").sshAgentForwarding, true);
  assert.equal(normalizeConfig(config(), {}).profiles.get("default").sshAgentForwarding, false);
  for (const key of ["sshAgentSocket", "sshKnownHostsPath"]) {
    for (const source of [join(workspace, "agent-source"), join(sessions, "default", "agent-source")]) {
      assert.throws(() => normalizeConfig({ ...cfg, piRpcApi: {
        ...cfg.piRpcApi, sandbox: { ...sandbox, [key]: source },
      } }, {}), /SSH sources must not be inside any profile/);
    }
  }
  for (const broken of [{ enable: false }, { enable: true, executable: "/bin/bwrap" }]) {
    assert.throws(() => normalizeConfig({ ...cfg, piRpcApi: { ...cfg.piRpcApi, sandbox: broken } }, {}), /SSH forwarding requires/);
  }
  assert.throws(() => normalizeConfig(config({ profiles: { default: { ...profiles.default, sshAgentForwarding: "true" } } }), {}), /sshAgentForwarding must be a boolean/);
  assert.throws(() => normalizeConfig({ ...cfg, piRpcApi: { ...cfg.piRpcApi, autoDiscoverProfiles: { ...cfg.piRpcApi.autoDiscoverProfiles, sshAgentForwarding: "true" } } }, {}), /sshAgentForwarding must be a boolean/);
});

test("sandbox executable must resolve to an immutable store path before any spawn", () => {
  const cfg = config({ sandbox: { enable: true, executable: "/bin/bwrap" } });
  let spawned = false;
  for (const missing of [false, true]) {
    assert.throws(() => createRuntime(cfg, {
      spawn() { spawned = true; },
      realpath(path) {
        if (path === "/bin/pi") return "/nix/store/00000000000000000000000000000000-pi/bin/pi";
        if (missing) throw new Error("missing sandbox");
        return "/tmp/bwrap";
      },
    }), missing ? /sandbox.executable could not be resolved: missing sandbox/ : /sandbox.executable must resolve to an immutable Nix store path/);
  }
  assert.equal(spawned, false);
});

const SANDBOX_STORE_EXECUTABLE = "/nix/store/11111111111111111111111111111111-bubblewrap/bin/bwrap";
const sandboxRealpath = (path) => path === "/bin/bwrap" ? SANDBOX_STORE_EXECUTABLE : "/nix/store/00000000000000000000000000000000-pi/bin/pi";

test("enabled sandbox wraps Pi and creates session storage before launch", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-sandbox-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), sessionDir = join(root, "history", "default");
  await mkdir(cwd);
  const { baseUrl, spawns } = await fixture(t, config({
    sandbox: { enable: true, executable: "/bin/bwrap" },
    profiles: { default: { cwd, sessionDir, args: ["--approve"] } },
  }), { realpath: sandboxRealpath });
  const id = await createSession(baseUrl, { profile: "default" });
  assert.equal((await stat(sessionDir)).isDirectory(), true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].file, SANDBOX_STORE_EXECUTABLE);
  assert.ok(spawns[0].args.includes("--ro-bind"));
  assert.ok(spawns[0].args.includes(cwd));
  assert.ok(spawns[0].args.includes(sessionDir));
  const command = spawns[0].args.indexOf("/nix/store/00000000000000000000000000000000-pi/bin/pi");
  assert.ok(command > 0);
  assert.deepEqual(spawns[0].args.slice(command + 1), ["--mode", "rpc", "--session-dir", sessionDir, "--session-id", id, "--approve"]);
  const second = await createSession(baseUrl, { profile: "default" });
  for (const [index, native] of [id, second].entries()) {
    const { args, options } = spawns[index];
    assert.equal(options.env.PI_RPC_FRESH_SESSION_ID, native);
    assert.equal(options.env.PI_RPC_PRIVATE_HISTORY, "1");
    const sources = args.flatMap((arg, i) => arg === "--bind" && args[i + 1].startsWith(sessionDir) ? [args[i + 1]] : []);
    assert.deepEqual(sources, [join(sessionDir, `${native}.jsonl`), join(sessionDir, ".families", native)]);
  }
});

test("sandbox OAuth socket only accepts provider IDs and never returns refresh data or errors", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-codex-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const calls = [];
  const { baseUrl, spawns, runtime } = await fixture(t, config({
    sandbox: { enable: true, executable: "/bin/bwrap" },
    profiles: { default: { cwd, sessionDir: join(root, "history"), env: { PI_RPC_CODEX_AUTH_SOCKET: "/ignored" } } },
  }), {
    realpath: sandboxRealpath,
    async oauth(provider) {
      calls.push(provider);
      if (provider === "openai-codex") throw new Error("private details");
      return { access: "fixture", expires: 123, refresh: "not shared" };
    },
  });
  await createSession(baseUrl, { profile: "default" });
  const [{ args, options }] = spawns;
  assert.equal(options.env.PI_RPC_CODEX_AUTH_SOCKET, undefined);
  const destination = "/run/pi-seed/codex.sock";
  const i = args.indexOf(destination);
  const path = args[i - 1];
  assert.deepEqual(args.slice(i - 2, i + 4), ["--ro-bind", path, destination, "--setenv", "PI_RPC_CODEX_AUTH_SOCKET", destination]);
  const request = async name => {
    const socket = createConnection(path);
    socket.end(name);
    let result = "";
    for await (const chunk of socket) result += chunk;
    return result;
  };
  assert.equal(await request("cursor\n"), "");
  assert.equal(await request("../cursor"), "");
  assert.equal(await request("a".repeat(65)), "");
  assert.deepEqual(JSON.parse(await request("cursor")), { access: "fixture", expires: 123 });
  assert.equal(await request("openai-codex"), "");
  assert.deepEqual(JSON.parse(await request("codex-work")), { access: "fixture", expires: 123 });
  assert.deepEqual(calls, ["cursor", "openai-codex", "codex-work"]);
  await runtime.close();
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("live checkpoints survive abrupt and orderly shutdown without replaying interrupted work", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-restart-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), sessionDir = join(root, "sessions");
  await mkdir(cwd);
  const cfg = config({
    restoreSessions: true, sandbox: { enable: true, executable: "/bin/bwrap" },
    profiles: { default: { cwd, sessionDir } },
  });
  const options = { historyIndexDir: join(root, "index"), realpath: sandboxRealpath };
  const first = await fixture(t, cfg, options);
  const busy = await createSession(first.baseUrl, {});
  const idle = await createSession(first.baseUrl, {});
  const exited = await createSession(first.baseUrl, {});
  const ended = await createSession(first.baseUrl, {});
  first.children[0].output({ type: "agent_start" });
  first.children[2].emit("exit", 1, null);
  assert.equal((await request(first.baseUrl, `/v1/sessions/${ended}`, { method: "DELETE" })).response.status, 204);
  // Capture only what was durable BEFORE close, as with a container SIGKILL.
  const crash = join(root, "crash");
  await mkdir(crash, { mode: 0o700 });
  await copyFile(join(options.historyIndexDir, "history.sqlite"), join(crash, "history.sqlite"));
  await first.runtime.close();
  const second = await fixture(t, cfg, { ...options, historyIndexDir: crash });
  const live = (await request(second.baseUrl, "/v1/sessions")).body.sessions;
  assert.deepEqual(live.map(s => s.nativeSessionId), [busy, idle]);
  assert.deepEqual(live.map(s => s.restoredFrom), [busy, idle]);
  for (const [i, session] of live.entries()) {
    assert.notEqual(session.id, session.nativeSessionId);
    assert.equal(session.status, "running");
    assert.deepEqual(session.pendingUi, []);
    assert.equal(second.children[i].input, "");
    const { file, args, options } = second.spawns[i];
    assert.equal(file, SANDBOX_STORE_EXECUTABLE);
    assert.equal(args[args.indexOf("--session") + 1], join(sessionDir, `${session.nativeSessionId}.jsonl`));
    assert.equal(options.env.PI_RPC_FRESH_SESSION_ID, undefined);
    assert.equal(options.env.PI_POST_RESUME, "stage");
  }
  assert.equal((await request(second.baseUrl, "/v1/sessions", { method: "POST", body: { resume: busy } })).body.error.code, "resume_in_use");
  await second.runtime.sessions.get(live[1].id).stop("idle_cleanup");
  await second.runtime.close();
  const third = await fixture(t, cfg, { ...options, historyIndexDir: crash });
  const again = (await request(third.baseUrl, "/v1/sessions")).body.sessions;
  assert.deepEqual(again.map(s => [s.nativeSessionId, s.restoredFrom]), [[busy, live[0].id]]);
  assert.equal(third.children[0].input, "");
  assert.ok(!again.some(s => s.nativeSessionId === exited));
});

test("recovery waits for the boot script's SSH socket and still uses sandbox validation", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-ssh-boot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), sessionDir = join(root, "sessions"), sshAgentSocket = join(root, "agent.sock");
  const sshKnownHostsPath = join(root, "known_hosts");
  await mkdir(cwd);
  await writeFile(sshKnownHostsPath, "fixture\n");
  const cfg = config({
    restoreSessions: true, sandbox: { enable: true, executable: "/bin/bwrap", sshAgentSocket, sshKnownHostsPath },
    profiles: { default: { cwd, sessionDir, sshAgentForwarding: true } },
  });
  const options = { historyIndexDir: join(root, "index"), realpath: sandboxRealpath };
  const agent = createSocketServer();
  t.after(() => agent.close());
  agent.listen(sshAgentSocket);
  await once(agent, "listening");
  const first = await fixture(t, cfg, options);
  const id = await createSession(first.baseUrl, {});
  await first.runtime.close();
  await new Promise(resolve => agent.close(resolve));
  const timer = setTimeout(() => agent.listen(sshAgentSocket), 150);
  t.after(() => clearTimeout(timer));
  const second = await fixture(t, cfg, options);
  assert.deepEqual([...second.runtime.sessions.values()].map(s => s.nativeSessionId), [id]);
  assert.ok(second.spawns[0].args.includes(sshAgentSocket));
});

test("recovery skips missing and archived histories and honors the current limit and opt-out", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-restart-filter-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionDir = join(root, "sessions"), options = { historyIndexDir: join(root, "index") };
  await mkdir(sessionDir);
  const cfg = config({ restoreSessions: true, profiles: { default: { cwd: "/workspace", sessionDir } } });
  const first = await fixture(t, cfg, options);
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const id = await createSession(first.baseUrl, {});
    ids.push(id);
    if (i) await writeFile(join(sessionDir, `${id}.jsonl`), JSON.stringify({ type: "session", version: 3, id, cwd: "/workspace" }) + "\n");
  }
  await first.runtime.close();
  await writeFile(join(sessionDir, `.archived-${ids[1]}`), "");
  cfg.piRpcApi.limits.maxSessions = 1;
  const second = await fixture(t, cfg, options);
  assert.deepEqual([...second.runtime.sessions.values()].map(s => s.nativeSessionId), [ids[2]]);
  await second.runtime.close();
  cfg.piRpcApi.restoreSessions = false;
  const disabled = await fixture(t, cfg, options);
  assert.equal(disabled.spawns.length, 0);
  await disabled.runtime.close();
  cfg.piRpcApi.restoreSessions = true;
  const enabled = await fixture(t, cfg, options);
  assert.equal(enabled.spawns.length, 0, "disabled recovery clears stale checkpoints");
});

test("first sandboxed resume tolerates NUL padding and incomplete JSONL records without rewriting history", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-sandbox-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), sessionDir = join(root, "history", "default");
  await mkdir(cwd);
  await mkdir(sessionDir, { recursive: true });
  const file = join(sessionDir, `legacy_${RESUME_ID}.jsonl`);
  const header = { type: "session", version: 3, id: RESUME_ID, cwd };
  const entry = { type: "message", id: "one", parentId: null, message: { role: "user", content: "hello" } };
  const original = [JSON.stringify(header), "\0".repeat(64), "  ", JSON.stringify(entry), '{"type":'].join("\n");
  await writeFile(file, original);
  const { baseUrl, spawns } = await fixture(t, config({
    sandbox: { enable: true, executable: "/bin/bwrap" },
    profiles: { default: { cwd, sessionDir } },
  }), { realpath: sandboxRealpath });
  const result = await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: RESUME_ID } });
  assert.equal(result.response.status, 201, JSON.stringify(result.body.error));
  assert.equal(result.body.session.nativeSessionId, RESUME_ID);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].args[spawns[0].args.indexOf("--session") + 1], file);
  assert.equal(await readFile(file, "utf8"), original);
});

test("sandbox policy failures never spawn an unconfined Pi", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-sandbox-reject-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const { baseUrl, spawns } = await fixture(t, config({
    sandbox: { enable: true, executable: "/bin/bwrap" },
    profiles: { default: { cwd, sessionDir: root } },
  }), { realpath: sandboxRealpath });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } });
    assert.equal(result.response.status, 502);
    assert.equal(result.body.error.code, "spawn_failed");
    assert.equal(spawns.length, 0);
  }
});

function config(overrides = {}) {
  const base = {
    piRpcApi: {
      host: "127.0.0.1",
      port: 0,
      executable: "/bin/pi",
      allowedOrigins: ["https://client.example"],
      auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ALL_SCOPES }] },
      allowedCommands: ["prompt", "get_state", "abort"],
      profiles: {
        default: {
          cwd: "/workspace",
          sessionDir: "/sessions",
          args: ["--approve"],
          env: { PROFILE_VALUE: "yes" },
        },
      },
      limits: {
        maxSessions: 4,
        maxSseClients: 2,
        maxBodyBytes: 1024,
        maxRecordBytes: 1024,
        maxEvents: 10,
        maxEventBytes: 4096,
        maxStderrBytes: 1024,
        maxPendingCommands: 2,
        maxPendingUi: 2,
        commandTimeoutMs: 500,
        idleTimeoutMs: 10_000,
        cleanupIntervalMs: 1_000,
        sseHeartbeatMs: 1_000,
        shutdownGraceMs: 10,
        killGraceMs: 10,
        requestTimeoutMs: 2_000,
      },
    },
  };
  const api = base.piRpcApi;
  for (const [key, value] of Object.entries(overrides)) {
    api[key] = value && typeof value === "object" && !Array.isArray(value) && typeof api[key] === "object"
      ? { ...api[key], ...value }
      : value;
  }
  return base;
}

function browserDuplexPair() {
  let a, b;
  const endpoint = (peer) => new Duplex({
    read() {},
    write(chunk, encoding, done) { peer().push(Buffer.from(chunk)); done(); },
    final(done) { peer().push(null); done(); },
    destroy(error, done) { if (!peer().destroyed) peer().destroy(); done(error); },
  });
  a = endpoint(() => b); b = endpoint(() => a);
  return [a, b];
}

class FakeChild extends EventEmitter {
  constructor(browser = false) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdio = [this.stdin, this.stdout, this.stderr];
    if (browser) [this.stdio[3], this.browserPeer] = browserDuplexPair();
    this.input = "";
    this.signals = [];
    this.exited = false;
    this.stdin.on("data", (chunk) => { this.input += chunk.toString(); });
  }

  kill(signal) {
    this.signals.push(signal);
    if (!this.exited) {
      this.exited = true;
      queueMicrotask(() => this.emit("exit", null, signal));
    }
    return true;
  }

  output(value, ending = "\n") {
    this.stdout.write(`${JSON.stringify(value)}${ending}`);
  }
}

async function fixture(t, customConfig = config(), options = {}) {
  const children = [];
  const spawns = [];
  const spawn = (file, args, spawnOptions) => {
    const child = new FakeChild(spawnOptions.stdio[3] === "pipe");
    if (spawnOptions.stdio[4] === "pipe") child.stdio[4] = new PassThrough();
    if (spawnOptions.stdio[7] === "pipe") child.stdio[7] = new PassThrough();
    if (spawnOptions.stdio[8] === "pipe") {
      child.pid = 4000 + children.length;
      child.stdio[8] = new PassThrough();
    }
    if (spawnOptions.stdio[5] === "pipe") [child.stdio[5], child.postPeer] = browserDuplexPair();
    if (spawnOptions.stdio[6] === "pipe") [child.stdio[6], child.defaultsPeer] = browserDuplexPair();
    if (child.browserPeer && options.browserHandler) serveBrowserChannel(child.browserPeer, options.browserHandler);
    children.push(child);
    spawns.push({ file, args, options: spawnOptions });
    options.onSpawn?.(child, args);
    return child;
  };
  const postRoot = customConfig.piRpcApi.sandbox?.enable ? await mkdtemp(join(tmpdir(), "pi-post-runtime-")) : undefined;
  const historyIndexDir = options.historyIndexDir ?? await mkdtemp(join(tmpdir(), "pi-rpc-index-"));
  const runtime = createRuntime(customConfig, {
    spawn,
    historyIndexDir,
    postRoot,
    now: options.now,
    randomUUID: options.randomUUID,
    realpath: options.realpath ?? (() => "/nix/store/00000000000000000000000000000000-pi/bin/pi"),
    requestResources: options.requestResources,
    signalProcessGroup: options.signalProcessGroup,
    diagnostics: options.diagnostics,
    defaultsStore: options.defaultsStore,
    publicCatalog: options.publicCatalog,
    oauth: options.oauth,
    browserSettingsPath: options.browserSettingsPath,
    projectMcpSettingsDir: options.projectMcpSettingsDir,
  });
  const address = await runtime.listen();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await runtime.close();
    if (postRoot) await rm(postRoot, { recursive: true, force: true });
    if (!options.historyIndexDir) await rm(historyIndexDir, { recursive: true, force: true });
  });
  return { runtime, children, spawns, baseUrl, postRoot };
}

test("online sandboxes receive a private public catalog snapshot via bwrap, offline profiles never fetch", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-public-seed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const profiles = {
    default: { cwd, sessionDir: join(root, "sessions") },
    offline: { cwd, sessionDir: join(root, "offline"), args: ["--offline"] },
    env: { cwd, sessionDir: join(root, "env"), env: { PI_OFFLINE: "1" } },
  };
  let reads = 0;
  const seed = Buffer.from('{"openai":{"models":[]}}');
  const f = await fixture(t, config({ profiles, sandbox: { enable: true, executable: "/bin/bwrap" } }), {
    realpath: sandboxRealpath, publicCatalog: { seed() { reads++; return seed; } },
  });
  for (const profile of Object.keys(profiles)) await createSession(f.baseUrl, { profile });
  assert.equal(reads, 1);
  const args = f.spawns[0].args, index = args.indexOf("--file");
  assert.deepEqual(args.slice(index, index + 3), ["--file", "7", "/run/pi-seed/models-store.json"]);
  assert.deepEqual(f.children[0].stdio[7].read(), seed);
  assert.ok(f.children[0].stdio[7].writableEnded);
  for (const spawn of f.spawns.slice(1)) assert.equal(spawn.options.stdio.length, 7);
});

test("live profile discovery adds projects without restarting sessions and respects exclusions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-live-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), sessionDirPrefix = join(root, "history");
  await mkdir(workspace);
  await mkdir(join(root, "outside"));
  const f = await fixture(t, config({
    profiles: { default: { cwd: workspace, sessionDir: join(sessionDirPrefix, "--workspace--") },
      custom: { cwd: root, sessionDir: join(root, "custom-history"), args: ["--no-context-files"] } },
    autoDiscoverProfiles: { enable: true, root: workspace, sessionDirPrefix, exclude: ["ignored"],
      args: ["--approve"], env: { LIVE_PROJECT: "yes" }, allowedCommands: ["get_state"] },
  }));
  const original = await createSession(f.baseUrl);
  const profileMap = f.runtime.config.profiles;
  const defaultProfile = profileMap.get("default");
  for (const name of ["alpha", "custom", "ignored", "tmp-scratch", ".hidden"]) await mkdir(join(workspace, name));
  await writeFile(join(workspace, "regular-file"), "not a project");
  await symlink(join(root, "outside"), join(workspace, "escaped"));
  const result = await request(f.baseUrl, "/v1/profiles");
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.profiles, ["default", "custom", "alpha"]);
  assert.equal(f.runtime.config.profiles, profileMap);
  assert.equal(profileMap.get("default"), defaultProfile);
  assert.deepEqual(profileMap.get("custom").args, ["--no-context-files"]);
  assert.deepEqual(profileMap.get("alpha").args, ["--approve"]);
  assert.deepEqual([...profileMap.get("alpha").allowedCommands], ["get_state"]);
  const folders = await request(f.baseUrl, "/v1/folders");
  assert.ok(folders.body.roots.some((item) => item.profile === "alpha" && item.path === join(workspace, "alpha")));
  await createSession(f.baseUrl, { profile: "alpha" });
  assert.equal(f.spawns[1].options.cwd, join(workspace, "alpha"));
  assert.equal(f.spawns[1].options.env.LIVE_PROJECT, "yes");
  assert.ok(f.spawns[1].args.includes(join(sessionDirPrefix, "--alpha--")));
  assert.ok((await request(f.baseUrl, "/v1/sessions")).body.sessions.some((item) => item.id === original));
  assert.deepEqual(f.children[0].signals, []);
  await request(f.baseUrl, "/v1/profiles");
  assert.equal(f.spawns.length, 2, "profile reads never spawn or restart Pi");
  assert.deepEqual(f.runtime.config.discoveredProfiles, ["alpha"]);
});

test("live profile discovery fails atomically and recovers without restarting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-live-profiles-failure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), sessionDirPrefix = join(root, "history");
  await mkdir(join(workspace, "first"), { recursive: true });
  const limited = "profile-probe-no-scope";
  const f = await fixture(t, config({
    auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ALL_SCOPES },
      { sha256: createHash("sha256").update(limited).digest("hex"), scopes: ["sessions:read"] }] },
    profiles: { default: { cwd: workspace, sessionDir: join(sessionDirPrefix, "--workspace--") } },
    autoDiscoverProfiles: { enable: true, root: workspace, sessionDirPrefix, maxProfiles: 1 },
  }));
  const first = f.runtime.config.profiles.get("first");
  await mkdir(join(workspace, "second"));
  assert.equal((await request(f.baseUrl, "/v1/profiles", { auth: false })).response.status, 401);
  assert.equal((await request(f.baseUrl, "/v1/profiles", { token: limited })).response.status, 403);
  let result = await request(f.baseUrl, "/v1/profiles");
  assert.equal(result.response.status, 503);
  assert.equal(result.body.error.code, "profile_discovery_failed");
  assert.deepEqual([...f.runtime.config.profiles.keys()], ["default", "first"]);
  await rm(join(workspace, "first"), { recursive: true });
  // Missing projects remain owned and count toward the limit until restart.
  assert.equal((await request(f.baseUrl, "/v1/profiles")).response.status, 503);
  await rm(join(workspace, "second"), { recursive: true });
  await rename(workspace, `${workspace}-offline`);
  assert.equal((await request(f.baseUrl, "/v1/profiles")).response.status, 503);
  await rename(`${workspace}-offline`, workspace);
  result = await request(f.baseUrl, "/v1/profiles");
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.profiles, ["default", "first"]);
  assert.equal(f.runtime.config.profiles.get("first"), first);
});

test("live profile discovery reclaims orphan history when a project returns", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-live-profiles-orphan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), sessionDirPrefix = join(root, "history");
  const orphanDir = join(sessionDirPrefix, "--returned--");
  await mkdir(workspace);
  await mkdir(orphanDir, { recursive: true });
  await writeFile(join(orphanDir, `${RESUME_ID}.jsonl`), JSON.stringify({
    type: "session", version: 3, id: RESUME_ID, cwd: join(workspace, "returned"), timestamp: "2026-01-01T00:00:00Z",
  }) + "\n");
  const f = await fixture(t, config({
    profiles: { default: { cwd: workspace, sessionDir: join(sessionDirPrefix, "--workspace--") } },
    autoDiscoverProfiles: { enable: true, root: workspace, sessionDirPrefix },
  }));
  const defaultProfile = f.runtime.config.profiles.get("default");
  assert.deepEqual(defaultProfile.extraSessionDirs, [orphanDir]);
  await mkdir(join(workspace, "returned"));
  await rename(sessionDirPrefix, `${sessionDirPrefix}-offline`);
  await writeFile(sessionDirPrefix, "not a directory");
  assert.equal((await request(f.baseUrl, "/v1/profiles")).response.status, 503);
  assert.deepEqual([...f.runtime.config.profiles.keys()], ["default"]);
  assert.equal(f.runtime.config.profiles.get("default"), defaultProfile);
  assert.deepEqual(defaultProfile.extraSessionDirs, [orphanDir]);
  assert.deepEqual(f.runtime.config.discoveredProfiles, []);
  await rm(sessionDirPrefix);
  await rename(`${sessionDirPrefix}-offline`, sessionDirPrefix);
  assert.equal((await request(f.baseUrl, "/v1/profiles")).response.status, 200);
  assert.equal(f.runtime.config.profiles.get("default").extraSessionDirs, undefined);
  assert.equal(f.runtime.config.profiles.get("returned").sessionDir, orphanDir);
  assert.ok((await request(f.baseUrl, "/v1/history?profile=returned")).body.sessions.some((item) => item.id === RESUME_ID));
  assert.ok(!(await request(f.baseUrl, "/v1/history?profile=default")).body.sessions.some((item) => item.id === RESUME_ID));
});

test("live profile discovery preserves history ownership for an active orphan fallback session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-live-profiles-active-orphan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), sessionDirPrefix = join(root, "history");
  const orphanDir = join(sessionDirPrefix, "--returned--");
  await mkdir(workspace);
  await mkdir(orphanDir, { recursive: true });
  await writeFile(join(orphanDir, `${RESUME_ID}.jsonl`), JSON.stringify({
    type: "session", version: 3, id: RESUME_ID, cwd: join(workspace, "returned"), timestamp: "2026-01-01T00:00:00Z",
  }) + "\n");
  const f = await fixture(t, config({
    profiles: { default: { cwd: workspace, sessionDir: join(sessionDirPrefix, "--workspace--") } },
    autoDiscoverProfiles: { enable: true, root: workspace, sessionDirPrefix },
  }));
  const originalProfile = f.runtime.config.profiles.get("default");
  const resumed = await createSession(f.baseUrl, { profile: "default", resume: RESUME_ID });
  await mkdir(join(workspace, "returned"));
  assert.equal((await request(f.baseUrl, "/v1/profiles")).response.status, 200);
  assert.deepEqual(originalProfile.extraSessionDirs, [orphanDir], "running session history roots are immutable snapshots");
  assert.equal(f.runtime.config.profiles.get("default").extraSessionDirs, undefined);
  assert.deepEqual(f.children[0].signals, []);
  assert.equal((await request(f.baseUrl, `/v1/sessions/${resumed}`, { method: "DELETE" })).response.status, 204);
  assert.ok((await stat(join(orphanDir, `.archived-${RESUME_ID}`))).isFile());
});

test("live profile discovery revalidates session-directory overlap and SSH source boundaries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-live-profiles-security-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const ssh of [false, true]) {
    const workspace = join(root, ssh ? "ssh" : "overlap"), sessionDirPrefix = join(root, ssh ? "ssh-history" : "history");
    const name = ssh ? "agent-source" : "workspace";
    await mkdir(workspace);
    const f = await fixture(t, config({
      profiles: { default: { cwd: root, sessionDir: join(sessionDirPrefix, "--workspace--") } },
      ...(ssh ? { sandbox: { enable: true, executable: "/bin/bwrap", sshAgentSocket: join(workspace, name, "agent.sock") } } : {}),
      autoDiscoverProfiles: { enable: true, root: workspace, sessionDirPrefix, sshAgentForwarding: ssh },
    }), { realpath: sandboxRealpath });
    await mkdir(join(workspace, name));
    const result = await request(f.baseUrl, "/v1/profiles");
    assert.equal(result.response.status, 503);
    assert.equal(result.body.error.code, "profile_discovery_failed");
    assert.deepEqual([...f.runtime.config.profiles.keys()], ["default"]);
    assert.deepEqual(f.runtime.config.discoveredProfiles, []);
    assert.equal(f.spawns.length, 0);
  }
});

test("live profile discovery remains opt-in", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-live-profiles-disabled-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await fixture(t, config({
    profiles: { default: { cwd: root } },
    autoDiscoverProfiles: { enable: false, root, sessionDirPrefix: join(root, "history") },
  }));
  await mkdir(join(root, "not-discovered"));
  assert.deepEqual((await request(f.baseUrl, "/v1/profiles")).body.profiles, ["default"]);
});

test("sandboxed RPC sessions communicate through the supervisor without sharing registry or histories", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-post-separated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profiles = {};
  for (const name of ["alpha", "beta"]) {
    profiles[name] = { cwd: join(root, name), sessionDir: join(root, `sessions-${name}`) };
    await mkdir(profiles[name].cwd);
  }
  const f = await fixture(t, config({ profiles, sandbox: { enable: true, executable: "/bin/bwrap" } }), { realpath: sandboxRealpath });
  const alphaId = await createSession(f.baseUrl, { profile: "alpha", name: "alpha" });
  const betaId = await createSession(f.baseUrl, { profile: "beta", name: "dev brian" });
  const a = new PostClient(f.children[0].postPeer), b = new PostClient(f.children[1].postPeer);
  t.after(() => { a.close(); b.close(); });
  await a.request("register", { sessionId: alphaId });
  await b.request("register", { sessionId: betaId });
  const before = await a.request("list");
  assert.ok(before.sessions.some((entry) => entry.name === "dev brian" && entry.live));
  assert.equal((await a.request("resolve", { to: "dev brian" })).sameMain, false);
  // Forged child stdout cannot rebind its messaging principal to another root.
  f.children[0].output({ type: "response", command: "get_state", success: true, data: { sessionId: betaId } });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(a.request("register", { sessionId: betaId }), /identity/);
  assert.equal((await a.request("list")).selfAddress, before.selfAddress);
  await a.request("send", { to: "dev brian", body: "Fixture coordination across isolated workspaces" });
  const inbox = await b.request("poll");
  assert.equal(inbox.messages[0].body, "Fixture coordination across isolated workspaces");
  await b.request("ack", { id: inbox.messages[0].id });
  assert.equal((await b.request("poll")).messages.length, 0);
  for (const spawn of f.spawns) {
    assert.equal(spawn.options.env.PI_POST_BROKER_FD, "5");
    assert.equal(spawn.options.env.PI_POST_BROKER_SOCKET, undefined);
    assert.equal(spawn.options.stdio[5], "pipe");
    assert.ok(!spawn.args.includes(f.postRoot));
  }
  await writeFile(join(profiles.beta.sessionDir, `.archived-${betaId}`), "");
  assert.ok(!(await a.request("list", { all: true })).sessions.some((entry) => entry.sessionId === betaId));
  await assert.rejects(a.request("send", { to: "dev brian", body: "Do not wake archive" }), /archived/);
});

for (const missing of [true, false]) test(`resume ${missing ? "rebases missing" : "retains existing"} project cwd before spawning Pi`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-missing-cwd-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionDir = join(root, "sessions"), orphanDir = join(root, "orphan");
  await mkdir(sessionDir);
  await mkdir(orphanDir);
  const path = join(orphanDir, `saved_${RESUME_ID}.jsonl`);
  const tail = '\n{"type":"custom","id":"entry","data":"preserve me"}\n';
  const header = { type: "session", version: 3, id: RESUME_ID, cwd: join(root, "project"), timestamp: "2026-01-01T00:00:00Z" };
  if (!missing) await mkdir(header.cwd);
  await writeFile(path, JSON.stringify(header) + tail);
  let observedHeader;
  const cfg = config({ profiles: { default: { cwd: root, sessionDir } } });
  const f = await fixture(t, cfg, { onSpawn: () => { observedHeader = JSON.parse(readFileSync(path, "utf8").split("\n")[0]); } });
  // Orphan directories are normally populated by startup auto-discovery.
  f.runtime.config.profiles.get("default").extraSessionDirs = [orphanDir];
  f.runtime.config.profiles.get("default").allowSubdirectories = true;
  const result = await request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: RESUME_ID } });
  assert.equal(result.response.status, 201, JSON.stringify(result.body));
  const expectedCwd = missing ? root : header.cwd;
  assert.equal(f.spawns[0].options.cwd, expectedCwd);
  assert.deepEqual(observedHeader, { ...header, cwd: expectedCwd });
  assert.equal(await readFile(path, "utf8"), JSON.stringify({ ...header, cwd: expectedCwd }) + tail);
  const history = await request(f.baseUrl, "/v1/history?profile=default");
  assert.equal(history.response.status, 200);
  assert.ok(history.body.sessions.some((session) => session.id === RESUME_ID));
});

test("end stops the child and archives history across runtime restarts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-archive-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = config({ profiles: { default: { cwd: "/workspace", sessionDir: root } } });
  const first = await fixture(t, settings);
  const created = (await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  const source = join(root, `${created.nativeSessionId}.jsonl`);
  const original = JSON.stringify({ type: "session", version: 3, id: created.nativeSessionId, cwd: "/workspace" }) + "\n";
  await writeFile(source, original);
  // A failed archive must retain the stopped runtime slot for an explicit retry.
  const marker = join(root, `.archived-${created.nativeSessionId}`);
  await mkdir(marker);
  const failed = await request(first.baseUrl, `/v1/sessions/${created.id}`, { method: "DELETE" });
  assert.equal(failed.body.error.code, "archive_failed");
  assert.equal(first.children[0].exited, true);
  assert.equal((await request(first.baseUrl, "/v1/sessions")).body.sessions.length, 1);
  await rm(marker, { recursive: true });
  assert.equal((await request(first.baseUrl, `/v1/sessions/${created.id}`, { method: "DELETE" })).response.status, 204);
  assert.equal((await request(first.baseUrl, "/v1/sessions")).body.sessions.length, 0);
  await first.runtime.close();
  const second = await fixture(t, settings);
  assert.deepEqual((await request(second.baseUrl, "/v1/history?profile=default")).body.sessions, []);
  const archived = await request(second.baseUrl, "/v1/history?profile=default&includeArchived=true");
  assert.equal(archived.body.sessions[0].id, created.nativeSessionId);
  assert.equal(await readFile(source, "utf8"), original);
  assert.equal(archived.body.sessions[0].archived, true);
  const reopened = await request(second.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: created.nativeSessionId } });
  assert.equal(reopened.response.status, 201);
  assert.equal((await request(second.baseUrl, `/v1/sessions/${reopened.body.session.id}`, { method: "DELETE" })).response.status, 204);
  const rearchived = await request(second.baseUrl, "/v1/history?profile=default&includeArchived=true");
  assert.equal(rearchived.body.sessions.length, 1);
  assert.equal(rearchived.body.sessions[0].id, created.nativeSessionId);
  assert.equal(rearchived.body.sessions[0].archived, true);
  assert.equal(await readFile(source, "utf8"), original);
});

test("disconnected provider failures and retries are journaled without payloads or task replay", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-runtime-diagnostics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.jsonl");
  const diagnostics = createDiagnosticJournal({ path });
  t.after(() => diagnostics.close());
  const { runtime, baseUrl, children } = await fixture(t, config({
    allowedCommands: ["prompt", "get_state", "abort", "abort_retry", "set_auto_retry"],
  }), { diagnostics });
  const id = await createSession(baseUrl);
  const session = runtime.sessions.get(id), child = children[0];
  const privateText = "FAKE_PRIVATE_PROMPT_AND_CREDENTIAL";
  child.stderr.write(privateText);
  child.output({ type: "agent_start" });
  child.output({ type: "message_end", message: { role: "assistant", stopReason: "error",
    errorMessage: `WebSocket closed 1012 ${privateText}`,
    content: [{ type: "toolCall", name: "task", arguments: { prompt: privateText } }] } });
  child.output({ type: "agent_end", willRetry: true, messages: [privateText] });
  for (let attempt = 1; attempt <= 3; attempt++) {
    child.output({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 2000 * 2 ** (attempt - 1),
      errorMessage: `WebSocket closed 1012 ${privateText}` });
  }
  child.output({ type: "auto_retry_end", success: false, attempt: 3, finalError: `WebSocket closed 1012 ${privateText}` });
  assert.equal(session.clients.size, 0);
  assert.equal(session.metadata().activity, "running", "retry failure alone is not settlement");
  assert.equal(child.input, "", "diagnostics never replay a prompt, task, or abort");
  child.output({ type: "agent_settled", aborted: false });
  const change = session.sendCommand({ id: "retry-setting", type: "set_auto_retry", enabled: false, extra: privateText });
  child.output({ type: "response", id: "retry-setting", command: "set_auto_retry", success: true });
  await change;
  await runtime.close();
  await diagnostics.close();
  const text = await readFile(path, "utf8");
  assert.equal(text.includes(privateText), false);
  assert.equal(text.includes("toolCall"), false);
  const rows = text.trim().split("\n").map(JSON.parse);
  assert.ok(rows.every((row) => row.sessionId === id && row.nativeSessionId === id));
  assert.deepEqual(rows.map((row) => row.event), ["session_started", "session_first_output", "agent_start", "assistant_error", "agent_end",
    "auto_retry_start", "auto_retry_start", "auto_retry_start", "auto_retry_end", "agent_settled", "command_requested", "stop_requested", "child_exit"]);
  assert.ok(Number.isSafeInteger(rows[1].startupMs) && rows[1].startupMs >= 0);
  assert.equal(rows[3].websocketCode, 1012);
  assert.deepEqual(rows.filter((row) => row.event === "auto_retry_start").map((row) => row.attempt), [1, 2, 3]);
  assert.equal(rows.find((row) => row.event === "command_requested").enabled, false);
  assert.equal(rows.find((row) => row.event === "stop_requested").reason, "runtime_shutdown");
});

test("diagnostic sink failures cannot stop or change a session", async (t) => {
  const { runtime, baseUrl, children } = await fixture(t, config(), {
    diagnostics: { record() { throw new Error("unavailable journal"); } },
  });
  const id = await createSession(baseUrl);
  children[0].output({ type: "agent_start" });
  children[0].output({ type: "auto_retry_start", attempt: 1, errorMessage: "WebSocket closed 1012" });
  children[0].output({ type: "agent_end", willRetry: true });
  assert.equal(runtime.sessions.get(id).metadata().activity, "running");
  assert.equal(children[0].input, "");
  children[0].output({ type: "agent_settled", aborted: false });
  assert.equal(runtime.sessions.get(id).metadata().activity, "idle");
});

test("list metadata tracks all sessions without per-session RPC or SSE subscriptions", async (t) => {
  const { baseUrl, children } = await fixture(t);
  const create = () => request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } });
  const first = (await create()).body.session;
  const second = (await create()).body.session;
  const activity = async (id = first.id) => (await request(baseUrl, "/v1/sessions")).body.sessions.find((session) => session.id === id)?.activity;
  const completion = async () => (await request(baseUrl, "/v1/sessions")).body.sessions.find((session) => session.id === first.id).settledEventId;
  assert.equal(await completion(), null, "a fresh idle process is not a finished run");
  assert.equal(await activity(), "starting");
  children[0].output({ type: "agent_start" });
  assert.equal(await activity(), "running");
  assert.equal(await activity(second.id), "starting");
  children[0].output({ type: "extension_ui_request", id: "reply", method: "input", title: "Answer?" });
  assert.equal(await activity(), "waiting_reply");
  children[0].output({ type: "extension_ui_request", id: "approval", method: "confirm", title: "Allow?" });
  assert.equal(await activity(), "waiting_action");
  await request(baseUrl, `/v1/sessions/${first.id}/ui`, { method: "POST", body: { id: "approval", confirmed: false } });
  assert.equal(await activity(), "waiting_reply");
  await request(baseUrl, `/v1/sessions/${first.id}/ui`, { method: "POST", body: { id: "reply", value: "yes" } });
  children[0].output({ type: "agent_end" });
  assert.equal(await activity(), "running", "a low-level run end can still continue automatically");
  assert.equal(await completion(), null, "agent_end is not full completion");
  children[0].output({ type: "agent_settled" });
  assert.equal(await activity(), "idle");
  const firstCompletion = await completion();
  assert.ok(firstCompletion > 0);
  for (let i = 0; i < 12; i++) children[0].output({ type: "extension_ui_request", method: "notify", message: "hello" });
  assert.equal(await completion(), firstCompletion, "completion survives replay eviction and unrelated events");
  children[0].output({ type: "agent_start" });
  children[0].output({ type: "agent_settled" });
  assert.ok(await completion() > firstCompletion, "short runs between list requests retain distinct completion IDs");
  children[0].output({ type: "compaction_start", reason: "manual" });
  assert.equal(await activity(), "running");
  children[0].output({ type: "compaction_end", reason: "manual" });
  assert.equal(await activity(), "idle");
  const deleted = await request(baseUrl, `/v1/sessions/${first.id}`, { method: "DELETE" });
  assert.equal(deleted.response.status, 204);
  assert.equal(await activity(), undefined);
  assert.equal(await activity(second.id), "starting");
});

test("live metadata retains first-message titles and explicit names override previews", async (t) => {
  const f = await fixture(t);
  const session = (await request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  const child = f.children[0];
  const name = async () => (await request(f.baseUrl, "/v1/sessions")).body.sessions[0].name;
  assert.equal(await name(), null);
  child.output({ type: "response", command: "get_messages", success: true, data: { messages: [{ role: "user", content: "Inspect this project" }] } });
  assert.equal(await name(), "Inspect this project");
  child.output({ type: "response", command: "get_state", success: true, data: { sessionName: "", sessionId: session.nativeSessionId } });
  assert.equal(await name(), "Inspect this project", "an unnamed native snapshot does not erase the preview");
  child.output({ type: "response", command: "get_messages", success: true, data: { messages: [{ role: "user", content: "Later compacted context" }] } });
  assert.equal(await name(), "Inspect this project");
  child.output({ type: "response", command: "get_state", success: true, data: { sessionName: "Explicit name" } });
  assert.equal(await name(), "Explicit name");
});

test("expired approval replies remain single-use and never reach Pi", async (t) => {
  const f = await fixture(t);
  const session = (await request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  f.children[0].output({ type: "extension_ui_request", id: "expired", method: "confirm", title: "Allow?", timeout: 10 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const result = await request(f.baseUrl, `/v1/sessions/${session.id}/ui`, { method: "POST", body: { id: "expired", confirmed: true } });
  assert.equal(result.body.error.code, "ui_request_not_found");
  assert.equal(f.children[0].input, "");
  assert.deepEqual((await request(f.baseUrl, `/v1/sessions/${session.id}`)).body.session.pendingUi, []);
});

test("saved global default model metadata distinguishes unknown, unset, and selected", async (t) => {
  const f = await fixture(t);
  const session = (await request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  const metadata = async () => (await request(f.baseUrl, `/v1/sessions/${session.id}`)).body.session;
  assert.equal(session.defaultModel, null);
  const status = (statusText) => f.children[0].output({ type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-default-model", statusText });
  for (const model of [null, { provider: "codex-work", id: "Org/TargetModel" }]) {
    status(JSON.stringify({ scope: "global", model }));
    assert.deepEqual((await metadata()).defaultModel, { scope: "global", model });
  }
  for (const thinkingLevel of [null, "off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    status(JSON.stringify({ scope: "global", model: null, thinkingLevel }));
    assert.deepEqual((await metadata()).defaultModel, { scope: "global", model: null, thinkingLevel });
  }
  for (const thinkingLevel of ["invalid", 42, {}, ["high"]]) {
    status(JSON.stringify({ scope: "global", model: null, thinkingLevel }));
    assert.deepEqual((await metadata()).defaultModel, { scope: "global", model: null });
  }
  for (const auto of [true, false, null, "on", 1, {}]) {
    status(JSON.stringify({ scope: "global", model: null, auto }));
    assert.deepEqual((await metadata()).defaultModel, { scope: "global", model: null, ...(typeof auto === "boolean" ? { auto } : {}) });
  }
  for (const value of ["broken", '{}', '{"scope":"project","model":null}', '{"scope":"global","model":{"provider":1,"id":"x"}}']) {
    status(value);
    assert.equal((await metadata()).defaultModel, null);
  }
});

test("sandbox defaults persist through the supervisor, not private settings copies", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-shared-defaults-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "project"));
  let settings = { defaultProvider: "old", defaultModel: "old", theme: "light" }, writes = 0;
  const f = await fixture(t, config({ profiles: { default: { cwd: join(root, "project"), sessionDir: join(root, "sessions"), env: { PI_DEFAULTS_RPC_FD: "99" } } },
    sandbox: { enable: true, executable: "/bin/bwrap" } }), { realpath: sandboxRealpath, defaultsStore: async () => ({
      read: () => settings,
      async setDefaults(provider, model, thinking, auto) {
        writes++;
        settings = { ...settings, defaultProvider: provider, defaultModel: model, agentboxDefaultModel: { provider, model },
          defaultThinkingLevel: thinking, agentboxDefaultThinkingLevel: thinking, agentboxAutoDefault: auto };
      },
    }) });
  const id = await createSession(f.baseUrl);
  const client = createDefaultsClient(f.children[0].defaultsPeer);
  t.after(() => client.close());
  assert.equal(f.spawns[0].options.env.PI_DEFAULTS_RPC_FD, "6", "profiles cannot replace the bridge descriptor");
  assert.deepEqual(await client.request("read"), { defaultProvider: "old", defaultModel: "old" });
  const args = ["codex-work", "Org/Model", "high", false];
  await assert.rejects(client.request("setDefaults", args), /unavailable/, "FD access alone grants no host writes");
  f.children[0].stdin.on("data", async (chunk) => {
    const command = JSON.parse(chunk.toString());
    if (command.type !== "prompt") return;
    await client.request("setDefaults", args);
    f.children[0].output({ type: "response", id: command.id, command: "prompt", success: true });
  });
  assert.equal((await request(f.baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: {
    type: "prompt", message: "/agentbox-defaults save codex-work/Org/Model high off",
  } })).body.success, true);
  assert.equal(writes, 1);
  assert.equal(settings.theme, "light");
  await assert.rejects(client.request("setDefaults", args), /unavailable/, "a grant is single-use");
  await createSession(f.baseUrl);
  const fresh = createDefaultsClient(f.children[1].defaultsPeer);
  t.after(() => fresh.close());
  const saved = await fresh.request("read");
  assert.deepEqual(saved.agentboxDefaultModel, { provider: "codex-work", model: "Org/Model" });
  assert.equal(saved.agentboxDefaultThinkingLevel, "high");
  assert.equal(saved.agentboxAutoDefault, false);
  assert.equal(saved.theme, undefined);
});

test("cancelling a defaults command during host store initialization prevents its write", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-cancel-defaults-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "project"));
  let release, writes = 0;
  const f = await fixture(t, config({ profiles: { default: { cwd: join(root, "project"), sessionDir: join(root, "sessions") } },
    sandbox: { enable: true, executable: "/bin/bwrap" } }), { realpath: sandboxRealpath, defaultsStore: () => new Promise(resolve => {
      release = () => resolve({ read: () => ({}), async setThinking() { writes++; } });
    }) });
  const id = await createSession(f.baseUrl), child = f.children[0];
  const client = createDefaultsClient(child.defaultsPeer);
  t.after(() => client.close());
  child.stdin.on("data", chunk => {
    const command = JSON.parse(chunk.toString());
    const respond = success => child.output({ type: "response", id: command.id, command: command.type, success });
    if (command.type === "prompt") void client.request("setThinking", ["high"]).then(() => respond(true), () => respond(false));
    else respond(true);
  });
  const saving = request(f.baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "prompt", message: "/agentbox-defaults thinking high" } });
  const deadline = Date.now() + 1000;
  while (!release) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 1)); }
  await request(f.baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "abort" } });
  release();
  assert.equal((await saving).body.success, false);
  assert.equal(writes, 0);
});

test("auto mode changes require write scope, native identity, extension support and prompt permission", async (t) => {
  const reader = "read-only-token";
  const f = await fixture(t, config({ auth: { tokens: [
    { sha256: TOKEN_HASH, scopes: ALL_SCOPES },
    { sha256: createHash("sha256").update(reader).digest("hex"), scopes: ["sessions:read"] },
  ] } }));
  const session = (await request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  const route = `/v1/sessions/${session.id}/auto`;
  const change = (body, extra = {}) => request(f.baseUrl, route, { method: "POST", body, headers: { "X-Pi-Session-Id": session.nativeSessionId }, ...extra });
  const child = f.children[0];
  assert.equal(session.autoMode, null);
  assert.equal((await change({ enabled: true })).body.error.code, "auto_mode_unavailable");
  const status = (available, enabled) => child.output({ type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-auto", statusText: JSON.stringify({ available, enabled }) });
  status(true, false);
  assert.equal((await change({ enabled: true }, { token: reader })).response.status, 403);
  assert.equal((await change({ enabled: true }, { headers: { "X-Pi-Session-Id": RESUME_ID } })).response.status, 409);
  for (const body of [{}, { enabled: "yes" }, { enabled: true, command: "other" }, []]) {
    assert.equal((await change(body)).response.status, 400);
  }
  assert.equal(child.input, "", "rejected changes never send a command");
  let hold = false, suppressStatus = false, pending;
  const commands = [];
  child.stdin.on("data", (chunk) => {
    const command = JSON.parse(chunk.toString()); commands.push(command);
    if (hold) { pending = command; return; }
    if (!suppressStatus) status(true, command.message === "/auto on");
    child.output({ type: "response", id: command.id, command: "prompt", success: true });
  });
  assert.deepEqual((await change({ enabled: true })).body.autoMode, { available: true, enabled: true });
  assert.deepEqual((await change({ enabled: false })).body.autoMode, { available: true, enabled: false });
  assert.deepEqual(commands.map(({ type, message }) => ({ type, message })), [{ type: "prompt", message: "/auto on" }, { type: "prompt", message: "/auto off" }]);
  const meta = (await request(f.baseUrl, `/v1/sessions/${session.id}`)).body.session;
  assert.deepEqual(meta.autoMode, { available: true, enabled: false });
  suppressStatus = true;
  assert.equal((await change({ enabled: true })).body.error.code, "auto_mode_unchanged", "RPC success alone must not optimistically enable auto");
  suppressStatus = false;
  hold = true;
  const first = change({ enabled: true });
  const deadline = Date.now() + 1000;
  while (!pending) {
    assert.ok(Date.now() < deadline, "auto command reached Pi");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal((await change({ enabled: false })).body.error.code, "auto_mode_busy");
  status(true, true);
  child.output({ type: "response", id: pending.id, command: "prompt", success: true });
  assert.equal((await first).response.status, 200);
  hold = false;
  status(false, false);
  assert.equal((await change({ enabled: true })).body.error.code, "auto_mode_unavailable");
  child.output({ type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-auto", statusText: '{"available":true,"enabled":"yes"}' });
  assert.equal((await change({ enabled: true })).body.error.code, "auto_mode_unavailable");

  const restricted = await fixture(t, config({ allowedCommands: ["get_state"] }));
  const blocked = (await request(restricted.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  restricted.children[0].output({ type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-auto", statusText: '{"available":true,"enabled":false}' });
  assert.equal((await request(restricted.baseUrl, `/v1/sessions/${blocked.id}/auto`, { method: "POST", body: { enabled: true } })).body.error.code, "command_forbidden");
});

async function request(baseUrl, path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.auth !== false) headers.set("Authorization", `Bearer ${options.token ?? TOKEN}`);
  if (options.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method,
    headers,
    body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
    signal: options.signal,
  });
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : null };
}

async function createSession(baseUrl, body = { profile: "default" }) {
  const result = await request(baseUrl, "/v1/sessions", { method: "POST", body });
  assert.equal(result.response.status, 201);
  return result.body.session.id;
}

test("session resources gate launch, preserve choices on resume, and never leak Cargo defaults", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-cgroups-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const rust = { memoryHigh: 8 * 2 ** 30, memoryMax: 12 * 2 ** 30, cpuLimit: 2, cargoJobs: 2, cargoDebug: 0 };
  const cfg = config({ profiles: { default: { cwd, sessionDir: join(root, "sessions") } },
    sandbox: { enable: true, executable: "/bin/bwrap" }, resourcePresets: { rust }, resourceDefaults: { default: "rust" } });
  assert.throws(() => normalizeConfig(config({ resourcePresets: { rust } })), /sandbox/);
  assert.throws(() => normalizeConfig(config({ resourcePresets: { rust: { ...rust, memoryMax: 1 } } })), /preset/);
  const calls = [];
  let failing = false;
  const f = await fixture(t, cfg, { realpath: sandboxRealpath, signalProcessGroup(pid, signal) { f.children[pid - 4000].kill(signal); },
    async requestResources(req) {
      calls.push(req);
      if (failing) throw new Error("unavailable");
      return { currentBytes: 1234, peakBytes: 2345, oomKills: 1 };
    } });
  const profiles = (await request(f.baseUrl, "/v1/profiles")).body;
  assert.deepEqual(profiles.resourcePresets, [{ name: "rust", ...rust }]);
  assert.deepEqual(profiles.resourceDefaults, { default: "rust" });
  const post = body => request(f.baseUrl, "/v1/sessions", { method: "POST", body });
  assert.equal((await post({ resourcePreset: "__proto__" })).response.status, 400);
  assert.equal(f.spawns.length, 0);
  const id = await createSession(f.baseUrl);
  assert.equal(calls[0].action, "join");
  assert.equal(calls[0].pid, 4000);
  assert.deepEqual(calls[0].preset, rust);
  assert.ok(f.spawns[0].args.includes(SANDBOX_STORE_EXECUTABLE));
  const env = f.spawns[0].options.env;
  assert.equal(env.CARGO_BUILD_JOBS, "2");
  assert.equal(env.CARGO_PROFILE_DEV_DEBUG, "0");
  assert.equal(env.CARGO_PROFILE_TEST_DEBUG, "0");
  const path = `/v1/sessions/${id}/resources`;
  const update = body => request(f.baseUrl, path, { method: "PUT", body });
  assert.equal((await request(f.baseUrl, path)).body.oomKills, 1);
  assert.equal((await update({ resourcePreset: null, pid: 1 })).response.status, 400);
  assert.equal((await update({ resourcePreset: "missing" })).response.status, 400);
  const changed = await update({ resourcePreset: null });
  assert.equal(changed.body.resourcePreset, null);
  assert.equal(changed.body.launchPreset, "rust");
  assert.equal(calls.at(-1).group, calls[0].group);
  assert.equal(calls.at(-1).action, "set");
  f.children[0].kill("SIGTERM");
  await createSession(f.baseUrl, { resume: id });
  assert.equal(calls.at(-1).name, null);
  assert.notEqual(calls.at(-1).group, calls[0].group);
  assert.equal(f.spawns[1].options.env.CARGO_BUILD_JOBS, undefined);
  failing = true;
  assert.equal((await post({ resourcePreset: "rust" })).response.status, 503);
  assert.ok(f.children[2].stdio[8].destroyed);
  assert.equal((await request(f.baseUrl, "/v1/sessions")).body.sessions.length, 2);
});

test("project MCP visibility persists and only affects future Pi processes in that project", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-project-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectMcpSettingsDir = join(root, "project-mcp");
  const wire = "PI_AGENTBOX_PROJECT_MCP_HIDDEN";
  const cfg = config({ profiles: {
    default: { cwd: root, sessionDir: join(root, "default"), env: { [wire]: "not-supervisor-owned" } },
    other: { cwd: root, sessionDir: join(root, "other") },
  } });
  cfg.servers = { docs: {}, search: {}, off: { disabled: true } };
  const readToken = "test-project-mcp-reader";
  cfg.piRpcApi.auth.tokens.push({ sha256: createHash("sha256").update(readToken).digest("hex"), scopes: ["sessions:read"] });
  const path = "/v1/project-mcp?profile=default";
  const get = (baseUrl, query = path, options) => request(baseUrl, query, options);
  const put = (baseUrl, hidden, options) => request(baseUrl, path, { method: "PUT", body: { hidden }, ...options });
  const first = await fixture(t, cfg, { projectMcpSettingsDir });
  const { baseUrl, spawns } = first;
  const hidden = [{ server: "docs", tools: null }, { server: "search", tools: ["write-index"] }];
  assert.equal((await get(baseUrl, path, { auth: false })).response.status, 401);
  assert.equal((await get(baseUrl, "/v1/project-mcp?profile=missing")).response.status, 400);
  assert.deepEqual((await get(baseUrl, path, { token: readToken })).body, { servers: ["docs", "search"], hidden: [] });
  assert.equal((await put(baseUrl, hidden, { token: readToken })).response.status, 403);
  assert.equal((await put(baseUrl, [{ server: "off", tools: null }])).response.status, 400);
  assert.equal((await put(baseUrl, [{ server: "docs", tools: ["a", "a"] }])).response.status, 400);
  assert.equal((await put(baseUrl, [{ server: "docs", tools: null, enable: true }])).response.status, 400);
  await createSession(baseUrl);
  assert.equal(spawns[0].options.env[wire], undefined);
  assert.deepEqual((await put(baseUrl, hidden)).body, { servers: ["docs", "search"], hidden });
  assert.equal(spawns[0].options.env[wire], undefined);
  await createSession(baseUrl);
  assert.deepEqual(JSON.parse(spawns[1].options.env[wire]), hidden);
  await createSession(baseUrl, { profile: "other" });
  assert.equal(spawns[2].options.env[wire], undefined);
  await first.runtime.close();

  await mkdir(cfg.piRpcApi.profiles.default.sessionDir);
  await writeFile(join(cfg.piRpcApi.profiles.default.sessionDir, `${RESUME_ID}.jsonl`), `${JSON.stringify({ type: "session", id: RESUME_ID, cwd: root })}\n`);
  // Entries survive a server being removed from the managed catalog, and can be cleared.
  delete cfg.servers.docs;
  const second = await fixture(t, cfg, { projectMcpSettingsDir });
  assert.deepEqual((await get(second.baseUrl)).body, { servers: ["search"], hidden });
  await createSession(second.baseUrl, { profile: "default", resume: RESUME_ID });
  assert.deepEqual(JSON.parse(second.spawns[0].options.env[wire]), hidden);
  assert.deepEqual((await put(second.baseUrl, [])).body.hidden, []);
  await createSession(second.baseUrl);
  assert.equal(second.spawns[1].options.env[wire], undefined);

  await writeFile(join(projectMcpSettingsDir, `${Buffer.from("default").toString("hex")}.json`), "broken settings");
  assert.equal((await get(second.baseUrl)).response.status, 503);
  assert.deepEqual((await get(second.baseUrl, "/v1/project-mcp?profile=other")).body.hidden, []);
  assert.equal((await put(second.baseUrl, [])).response.status, 200);
  assert.deepEqual((await get(second.baseUrl)).body.hidden, []);
});

function waitForInput(child, pattern) {
  if (pattern.test(child.input)) return Promise.resolve();
  return new Promise((resolve) => {
    const listener = () => {
      if (pattern.test(child.input)) {
        child.stdin.off("data", listener);
        resolve();
      }
    };
    child.stdin.on("data", listener);
  });
}

async function conversationFixture(t, overrides = {}, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-conversation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = config({ allowedCommands: ["prompt", "get_state", "get_entries", "abort"],
    profiles: { default: { cwd: "/workspace", sessionDir: root } }, limits: { maxRecordBytes: 64 * 1024 }, ...overrides });
  const f = await fixture(t, cfg, { onSpawn(child, args) {
    const path = args.includes("--session") ? args[args.indexOf("--session") + 1] : null;
    const records = path ? readFileSync(path, "utf8").trim().split("\n").map(JSON.parse) : [];
    child.nativeId = records[0]?.id ?? args[args.indexOf("--session-id") + 1];
    child.entries = records.slice(1);
    child.state = { isStreaming: false, isCompacting: false, pendingMessageCount: 0, model: { provider: "test", id: "model" },
      thinkingLevel: "off", autoCompactionEnabled: true, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" };
    child.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().trim().split("\n")) {
        const command = JSON.parse(line);
        if (command.type === "set_context_window") {
          child.state.model.contextWindow = command.tokens;
          setImmediate(() => child.output({ type: "response", id: command.id, command: command.type, success: true }));
          continue;
        }
        if (["set_model", "set_thinking_level", "set_auto_compaction", "set_steering_mode", "set_follow_up_mode"].includes(command.type)) {
          const values = { set_model: ["model", { provider: command.provider, id: command.modelId }], set_thinking_level: ["thinkingLevel", command.level],
            set_auto_compaction: ["autoCompactionEnabled", command.enabled], set_steering_mode: ["steeringMode", command.mode], set_follow_up_mode: ["followUpMode", command.mode] };
          const [key, value] = values[command.type];
          if (!child.ignoreSettings) child.state[key] = value;
          setImmediate(() => child.output({ type: "response", id: command.id, command: command.type, success: !child.rejectSettings }));
          continue;
        }
        if (!["get_state", "get_entries"].includes(command.type)) continue;
        const respond = () => {
          options.beforeRead?.(child, command, f);
          const data = command.type === "get_state" ? { sessionId: child.nativeId, ...child.state }
            : { entries: child.entries, leafId: child.leafId === undefined ? child.entries.at(-1)?.id ?? null : child.leafId };
          child.output({ id: command.id, type: "response", command: command.type, success: true, data });
        };
        if (child.holdReads) child.releaseRead = respond;
        else setImmediate(respond);
      }
    });
    options.onSpawn?.(child, args);
  } });
  const id = await createSession(f.baseUrl);
  const source = f.children[0];
  f.source = source;
  const entry = (id, parentId, type, rest) => ({ id, parentId, type, timestamp: "2026-09-10T00:00:00.000Z", ...rest });
  source.entries = [
    entry("model", null, "model_change", { provider: "test", modelId: "model" }),
    entry("u1", "model", "message", { message: { role: "user", content: "same", timestamp: 1 } }),
    entry("a1", "u1", "message", { message: { role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: 2 } }),
    entry("offbranch", "a1", "message", { message: { role: "user", content: "not active", timestamp: 3 } }),
    entry("u2", "a1", "message", { message: { role: "user", content: [{ type: "text", text: "same" }, { type: "image", data: "YWJj", mimeType: "image/png" }], timestamp: 4 } }),
    entry("a2", "u2", "message", { message: { role: "assistant", content: [], timestamp: 5 } }),
  ];
  const path = join(root, `source_${source.nativeId}.jsonl`);
  const persist = () => writeFile(path, [JSON.stringify({ type: "session", version: 3, id: source.nativeId, cwd: "/workspace", timestamp: "2026-09-10T00:00:00.000Z" }), ...source.entries.map((e) => JSON.stringify(e))].join("\n") + "\n");
  await persist();
  const route = `/v1/sessions/${id}/conversation`;
  const body = { action: "fork", entryId: "a1", expectedNativeSessionId: source.nativeId, expectedLeafId: "a2" };
  return { ...f, id, source, root, path, persist, route, body,
    act: (changes = {}, requestOptions = {}) => request(f.baseUrl, route, { method: "POST", body: { ...body, ...(changes.action === "revert" ? { entryId: "u2" } : {}), ...changes }, ...requestOptions }) };
}

test("fork and revert accept persisted history from an approved workspace subdirectory", async (t) => {
  for (const action of ["fork", "revert"]) {
    const f = await conversationFixture(t);
    const original = (await readFile(f.path, "utf8")).replace('"cwd":"/workspace"', '"cwd":"/workspace/project"');
    await writeFile(f.path, original);
    assert.equal((await f.act({ action })).response.status, 200);
    assert.equal(await readFile(f.path, "utf8"), original);
  }
});

test("conversation errors distinguish size limits from unpersisted entries without exposing paths", async (t) => {
  const f = await conversationFixture(t);
  await writeFile(f.path, (await readFile(f.path, "utf8")) + " ".repeat(64 * 1024));
  let result = await f.act();
  assert.equal(result.body.error.code, "history_unavailable");
  assert.match(result.body.error.message, /exceeding maxRecordBytes \(65536\)/);
  assert.equal(result.body.error.message.includes(f.root), false);
  await f.persist();
  f.source.entries.at(-1).message.content = "not persisted";
  result = await f.act({ action: "revert" });
  assert.equal(result.body.error.code, "history_unavailable");
  assert.match(result.body.error.message, /does not match Pi's in-memory entries/);
  assert.equal(f.children.length, 1);
});

test("thinking levels use model-reported values and changing them requires write scope", async (t) => {
  const reader = "thinking-reader", writer = "thinking-writer";
  const cfg = config({ allowedCommands: undefined, auth: { tokens: [
    { sha256: TOKEN_HASH, scopes: ALL_SCOPES },
    { sha256: createHash("sha256").update(reader).digest("hex"), scopes: ["sessions:read"] },
    { sha256: createHash("sha256").update(writer).digest("hex"), scopes: ["sessions:write"] },
  ] } });
  assert.ok(normalizeConfig(cfg).profiles.get("default").allowedCommands.has("set_thinking_level"));
  assert.ok(normalizeConfig(cfg).profiles.get("default").allowedCommands.has("set_context_window"));
  const f = await fixture(t, cfg);
  const id = await createSession(f.baseUrl), child = f.children[0];
  const meta = (await request(f.baseUrl, `/v1/sessions/${id}`)).body.session;
  let level = "low";
  const levels = ["off", "low", "high", "max"], received = [];
  child.stdin.on("data", (chunk) => {
    const command = JSON.parse(chunk.toString()); received.push(command);
    let data;
    if (command.type === "get_available_thinking_levels") data = { levels };
    if (command.type === "set_thinking_level") {
      if (!levels.includes(command.level)) { child.output({ type: "response", id: command.id, command: command.type, success: false, error: "Unsupported level" }); return; }
      level = command.level;
    }
    child.output({ type: "response", id: command.id, command: command.type, success: true, data });
  });
  const rpc = (body, token = TOKEN, native = meta.nativeSessionId) => request(f.baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", token, headers: { "X-Pi-Session-Id": native }, body });
  assert.deepEqual((await rpc({ type: "get_available_thinking_levels" }, reader)).body.data.levels, levels);
  assert.equal((await rpc({ type: "get_available_thinking_levels" }, writer)).response.status, 403);
  const windowCommand = { type: "set_context_window", provider: "codex-work", modelId: "gpt-6.3-astra", tokens: 456789 };
  assert.equal((await rpc(windowCommand, reader)).response.status, 403);
  assert.equal((await rpc(windowCommand, writer, RESUME_ID)).response.status, 409);
  assert.equal((await rpc({ type: "set_thinking_level", level: "max" }, reader)).response.status, 403);
  assert.equal((await rpc({ type: "set_thinking_level", level: "max" }, TOKEN, RESUME_ID)).response.status, 409);
  assert.equal(received.length, 1, "rejected mutations never reach Pi");
  assert.equal((await rpc({ type: "set_thinking_level", level: "max" }, writer)).body.success, true);
  assert.equal(level, "max");
  assert.equal((await rpc({ type: "set_thinking_level", level: "unknown" })).body.success, false);
  assert.equal(level, "max", "Pi rejects levels outside its model's capabilities");
});

test("conversation export preserves the complete tree and requires only read access", async (t) => {
  const reader = "export-reader", writer = "export-writer";
  const f = await conversationFixture(t, { auth: { tokens: [
    { sha256: TOKEN_HASH, scopes: ALL_SCOPES },
    { sha256: createHash("sha256").update(reader).digest("hex"), scopes: ["sessions:read"] },
    { sha256: createHash("sha256").update(writer).digest("hex"), scopes: ["sessions:write"] },
  ] } });
  f.source.entries.push(
    { id: "thinking", parentId: "a2", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "reasoning" }, { type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } }] } },
    { id: "tool", parentId: "thinking", type: "message", message: { role: "toolResult", toolCallId: "call", content: [{ type: "text", text: "/workspace" }] } },
    { id: "compact", parentId: "tool", type: "compaction", summary: "summary", firstKeptEntryId: "a2", tokensBefore: 100 },
  );
  const before = structuredClone(f.source.entries);
  const route = `/v1/sessions/${f.id}/export`;
  const result = await request(f.baseUrl, route, { token: reader });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.format, "agentbox-conversation");
  assert.equal(result.body.version, 1);
  assert.equal(result.body.nativeSessionId, f.source.nativeId);
  assert.equal(result.body.leafId, "compact");
  assert.equal(result.body.profile, "default");
  assert.deepEqual(result.body.entries, before, "includes off-branch, pre-compaction, image, thinking, tool and metadata entries");
  assert.deepEqual(f.source.entries, before, "export does not mutate the conversation");
  assert.equal((await request(f.baseUrl, route, { token: writer })).response.status, 403);
  f.source.state.isStreaming = true;
  assert.equal((await request(f.baseUrl, route)).body.error.code, "conversation_busy");
  f.source.state.isStreaming = false;
  assert.equal((await request(f.baseUrl, route)).response.status, 200, "a failed export releases its lock");
});

test("conversation GET returns authoritative active-branch message IDs", async (t) => {
  const f = await conversationFixture(t);
  const result = await request(f.baseUrl, f.route);
  assert.equal(result.response.status, 200);
  assert.equal(result.body.nativeSessionId, f.source.nativeId);
  assert.equal(result.body.leafId, "a2");
  assert.deepEqual(result.body.messages.map((m) => m.entryId), ["u1", "a1", "u2", "a2"]);
  assert.equal(result.body.messages[2].parentId, "a1");
  assert.deepEqual(result.body.messages[2].message, f.source.entries[4].message);
});

test("revert does not replay a mode as a model prompt when the child lacks the extension command", async (t) => {
  const f = await conversationFixture(t, {}, { onSpawn(child, args) {
    child.output({ type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-fast",
      statusText: JSON.stringify({ available: true, enabled: !args.includes("--session") }) });
    child.stdin.on("data", (chunk) => {
      const command = JSON.parse(chunk.toString());
      if (command.type === "get_commands") child.output({ type: "response", command: command.type, id: command.id, success: true,
        data: { commands: [{ name: "fast", source: "prompt" }] } });
    });
  } });
  assert.equal(f.runtime.sessions.get(f.id).fastMode.enabled, true);
  assert.equal((await f.act({ action: "revert" })).body.error.code, "settings_restore_failed");
  assert.doesNotMatch(f.children[1].input, /"type":"prompt"/);
  assert.equal(f.runtime.sessions.get(f.id).status, "running");
});

test("conversation restores current settings rather than prefix defaults, without exposing internal setters", async (t) => {
  const f = await conversationFixture(t, {}, { onSpawn(child) { child.state.contextLimits = { defaultTokens: 272000 }; } });
  Object.assign(f.source.state, { model: { provider: "other", id: "current", contextWindow: 456789 }, thinkingLevel: "high", autoCompactionEnabled: false, steeringMode: "all", followUpMode: "all" });
  f.source.state.contextLimits = { defaultTokens: 272000 };
  const source = f.runtime.sessions.get(f.id), stop = source.stop;
  source.stop = function () {
    assert.deepEqual(f.children[1].state, f.source.state);
    return stop.call(this);
  };
  assert.equal((await f.act({ action: "revert", entryId: "u1" })).response.status, 200);
  assert.deepEqual(f.children[1].state, f.source.state);
  for (const type of ["set_thinking_level", "set_context_window", "fork"]) {
    assert.equal((await request(f.baseUrl, `/v1/sessions/${f.id}/rpc`, { method: "POST", body: { type, level: "high" } })).response.status, 403);
  }
});

test("settings restoration rejection or mismatch never stops the source", async (t) => {
  for (const flag of ["rejectSettings", "ignoreSettings"]) {
    const f = await conversationFixture(t, {}, { onSpawn(child) { child[flag] = true; } });
    f.source.state.thinkingLevel = "high";
    assert.equal((await f.act({ action: "revert" })).body.error.code, "settings_restore_failed");
    assert.equal(f.source.exited, false);
    assert.equal(f.children[1].exited, true);
  }
});

test("native header rejects stale RPC/UI writes while preserving optional-header compatibility", async (t) => {
  const f = await conversationFixture(t);
  const reverted = await f.act({ action: "revert" });
  const rpc = `/v1/sessions/${f.id}/rpc`, ui = `/v1/sessions/${f.id}/ui`;
  const child = f.children[1];
  child.output({ type: "extension_ui_request", id: "dialog", method: "confirm" });
  const before = child.input;
  for (const [path, body] of [[rpc, { type: "prompt", message: "stale" }], [ui, { id: "dialog", confirmed: true }]]) {
    assert.equal((await request(f.baseUrl, path, { method: "POST", body, headers: { "X-Pi-Session-Id": f.source.nativeId } })).body.error.code, "conversation_stale");
    assert.equal((await request(f.baseUrl, path, { method: "POST", body, headers: { "X-Pi-Session-Id": "invalid" } })).response.status, 400);
  }
  assert.equal(child.input, before);
  assert.equal((await request(f.baseUrl, ui, { method: "POST", body: { id: "dialog", confirmed: true }, headers: { "X-Pi-Session-Id": reverted.body.session.nativeSessionId } })).response.status, 202);
  for (const headers of [{}, { "X-Pi-Session-Id": reverted.body.session.nativeSessionId }]) {
    const writing = request(f.baseUrl, rpc, { method: "POST", body: { type: "prompt", id: "write", message: "accepted" }, headers });
    await new Promise((resolve) => {
      child.stdin.once("data", () => { child.output({ type: "response", id: "write", command: "prompt", success: true }); resolve(); });
    });
    assert.equal((await writing).response.status, 200);
  }
  const preflight = await request(f.baseUrl, rpc, { method: "OPTIONS", headers: { Origin: "https://client.example" } });
  assert.match(preflight.response.headers.get("access-control-allow-headers"), /x-pi-session-id/);
});

test("replacement announces a nonterminal source exit and exposes switching metadata until commit", async (t) => {
  const f = await conversationFixture(t);
  const session = f.runtime.sessions.get(f.id), events = [];
  const publish = session.publish;
  session.publish = function (event) { events.push(event); return publish.call(this, event); };
  const stop = session.stop;
  let release, stopping;
  const stopped = new Promise((resolve) => { stopping = resolve; });
  session.stop = async function () {
    await stop.call(this);
    stopping();
    await new Promise((resolve) => { release = resolve; });
  };
  const stream = await fetch(`${f.baseUrl}/v1/sessions/${f.id}/events`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const streamText = stream.text();
  const action = f.act({ action: "revert" });
  await stopped;
  const replay = await streamText;
  assert.match(replay, /"event":"conversation_replacing"/);
  assert.match(replay, /"event":"conversation_source_exited"/);
  assert.doesNotMatch(replay, /"event":"child_exit"/);
  const metadata = await request(f.baseUrl, `/v1/sessions/${f.id}`);
  assert.equal(metadata.body.session.conversationReplacing, true);
  assert.equal((await request(f.baseUrl, f.route)).body.error.code, "conversation_locked");
  assert.ok(events.findIndex((e) => e.event === "conversation_replacing") < events.findIndex((e) => e.event === "conversation_source_exited"));
  assert.equal(events.some((e) => e.event === "child_exit"), false);
  release();
  assert.equal((await action).body.session.conversationReplacing, false);
});

test("late abandoned child exit releases native reservation and capacity", async (t) => {
  const f = await conversationFixture(t, { limits: { maxSessions: 2, maxRecordBytes: 64 * 1024 } }, { beforeRead(child, command, f) {
    if (child !== f.source) {
      child.ignoreSettings = true;
      child.kill = () => true; // Simulate SIGKILL not yet confirmed by an exit event.
    }
  } });
  f.source.state.thinkingLevel = "high";
  assert.equal((await f.act()).body.error.code, "settings_restore_failed");
  const abandoned = f.children[1];
  const resume = () => request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: abandoned.nativeId } });
  assert.equal((await resume()).body.error.code, "resume_in_use");
  assert.equal((await f.act()).body.error.code, "session_limit");
  abandoned.exited = true;
  abandoned.emit("exit", null, "SIGKILL");
  assert.equal((await resume()).response.status, 201);
});

test("fork includes the selected assistant in a separate child; source and files are unchanged", async (t) => {
  const f = await conversationFixture(t);
  const before = await readFile(f.path, "utf8");
  const result = await f.act();
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.notEqual(result.body.session.id, f.id);
  assert.notEqual(result.body.session.nativeSessionId, f.source.nativeId);
  assert.deepEqual(result.body.draft, { text: "", images: [] });
  assert.deepEqual(f.children[1].entries.map((e) => e.id), ["model", "u1", "a1"]);
  assert.equal(f.source.exited, false);
  assert.equal(await readFile(f.path, "utf8"), before);
  assert.equal(f.runtime.sessions.size, 2);
  assert.equal(f.children.some((child) => /"type":"fork"/.test(child.input)), false);
  const history = await request(f.baseUrl, "/v1/history?profile=default");
  assert.equal(history.body.sessions.length, 2);
});

test("fork preserves assistant thinking/tool content without trying to restore it as a draft", async (t) => {
  const f = await conversationFixture(t);
  const selected = f.source.entries.find((entry) => entry.id === "a1");
  selected.message.content = [
    { type: "thinking", thinking: "reasoning" },
    { type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } },
  ];
  await f.persist();
  const result = await f.act();
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.draft, { text: "", images: [] });
  assert.deepEqual(f.children[1].entries.at(-1), selected);
});

test("fork at the assistant leaf copies the complete active branch", async (t) => {
  const f = await conversationFixture(t);
  const result = await f.act({ entryId: "a2" });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.draft, { text: "", images: [] });
  assert.deepEqual(f.children[1].entries.map((entry) => entry.id), ["model", "u1", "a1", "u2", "a2"]);
});

test("revert restores user text and images while excluding the selected message", async (t) => {
  const f = await conversationFixture(t);
  const result = await f.act({ action: "revert" });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.draft, { text: "same", images: [{ type: "image", data: "YWJj", mimeType: "image/png" }] });
  assert.deepEqual(f.children[1].entries.map((entry) => entry.id), ["model", "u1", "a1"]);
});

test("revert fork-and-switches the same supervisor slot and retains original native history", async (t) => {
  const f = await conversationFixture(t);
  const original = f.runtime.sessions.get(f.id);
  const before = await readFile(f.path, "utf8");
  const result = await f.act({ action: "revert", entryId: "u1" });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.session.id, f.id);
  assert.notEqual(result.body.session.nativeSessionId, f.source.nativeId);
  assert.equal(f.source.exited, true);
  assert.deepEqual(result.body.draft, { text: "same", images: [] });
  assert.deepEqual(f.children[1].entries.map((e) => e.id), ["model"]);
  assert.equal(f.runtime.sessions.size, 1);
  assert.equal(await readFile(f.path, "utf8"), before);
  const current = f.runtime.sessions.get(f.id);
  assert.notEqual(current.events, original.events);
  assert.ok(current.events.records[0].id >= original.events.nextId);
  assert.equal(current.events.records.some((event) => JSON.parse(event.data).event === "child_exit"), false);
  assert.equal(JSON.parse(current.events.records.at(-1).data).event, "conversation_changed");
  assert.equal((await f.act()).body.error.code, "conversation_stale");
  const resumed = await request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: f.source.nativeId } });
  assert.equal(resumed.response.status, 201);
});

test("conversation rejects stale identity, off-branch/wrong-role targets and client paths", async (t) => {
  const f = await conversationFixture(t);
  for (const [changes, code] of [
    [{ expectedNativeSessionId: RESUME_ID }, "conversation_stale"], [{ expectedLeafId: "u1" }, "conversation_stale"],
    [{ entryId: "offbranch" }, "invalid_entry"], [{ entryId: "u2" }, "invalid_entry"],
    [{ action: "revert", entryId: "a1" }, "invalid_entry"], [{ entryId: "model" }, "invalid_entry"],
    [{ entryId: "/etc/passwd" }, "invalid_conversation"], [{ sessionPath: f.path }, "invalid_conversation"],
    [{ expectedLeafId: undefined }, "invalid_conversation"], [{ action: "delete" }, "invalid_conversation"],
  ]) assert.equal((await f.act(changes)).body.error.code, code);
  assert.equal(f.children.length, 1);
});

test("conversation requires read/write scopes, create only for fork, and allowed commands", async (t) => {
  const f = await conversationFixture(t);
  const token = f.runtime.config.tokens[0];
  for (const scopes of [["sessions:write", "sessions:create"], ["sessions:read", "sessions:create"], ["sessions:read", "sessions:write"]]) {
    token.scopes = new Set(scopes);
    assert.equal((await f.act()).response.status, 403);
  }
  assert.equal((await f.act({ action: "revert" })).response.status, 200);
  token.scopes = new Set(ALL_SCOPES);
  const current = f.runtime.sessions.get(f.id);
  current.profile.allowedCommands.delete("prompt");
  assert.equal((await f.act()).body.error.code, "command_forbidden");
  current.profile.allowedCommands.delete("get_entries");
  assert.equal((await request(f.baseUrl, f.route)).response.status, 403);
  assert.equal((await request(f.baseUrl, `/v1/sessions/${f.id}/rpc`, { method: "POST", body: { type: "fork", entryId: "u1" } })).response.status, 403);
});

test("conversation rejects streaming, compaction, queued messages, pending UI and uncertain writes", async (t) => {
  const f = await conversationFixture(t);
  for (const state of [{ isStreaming: true }, { isCompacting: true }, { pendingMessageCount: 1 }]) {
    const previous = { ...f.source.state };
    Object.assign(f.source.state, state);
    assert.equal((await f.act()).body.error.code, "conversation_busy");
    f.source.state = previous;
  }
  const session = f.runtime.sessions.get(f.id);
  session.uncertainWrite = true;
  assert.equal((await f.act()).body.error.code, "conversation_busy");
  session.uncertainWrite = false;
  f.source.output({ type: "extension_ui_request", id: "dialog", method: "confirm" });
  assert.equal((await f.act()).body.error.code, "conversation_busy");
  assert.equal(f.children.length, 1);
});

test("conversation lock rejects prompts, UI replies, delete, and competing actions while snapshot is pending", async (t) => {
  const f = await conversationFixture(t);
  f.source.holdReads = true;
  const action = f.act();
  await waitForInput(f.source, /"type":"get_state"/);
  for (const [path, opts] of [
    [f.route, { method: "POST", body: f.body }],
    [`/v1/sessions/${f.id}/rpc`, { method: "POST", body: { type: "prompt", message: "racing" } }],
    [`/v1/sessions/${f.id}/ui`, { method: "POST", body: { id: "dialog", cancelled: true } }],
    [`/v1/sessions/${f.id}`, { method: "DELETE" }],
  ]) assert.equal((await request(f.baseUrl, path, opts)).body.error.code, "conversation_locked");
  f.source.holdReads = false;
  f.source.releaseRead();
  assert.equal((await action).response.status, 200);
  assert.doesNotMatch(f.source.input, /racing/);
});

test("a pending write excludes conversation changes, including after write timeout", async (t) => {
  const f = await conversationFixture(t, { limits: { maxRecordBytes: 64 * 1024, commandTimeoutMs: 50 } });
  const prompt = request(f.baseUrl, `/v1/sessions/${f.id}/rpc`, { method: "POST", body: { type: "prompt", message: "hello" } });
  await waitForInput(f.source, /"type":"prompt"/);
  assert.equal((await f.act()).body.error.code, "conversation_busy");
  assert.equal((await prompt).response.status, 504);
  assert.equal((await f.act()).body.error.code, "conversation_busy");
});

test("automatic preflight compaction: a late prompt reply releases the write guard without replay", async (t) => {
  const f = await conversationFixture(t, { limits: { maxRecordBytes: 64 * 1024, commandTimeoutMs: 75 } });
  const path = `/v1/sessions/${f.id}`;
  const details = async () => (await request(f.baseUrl, path)).body.session;
  const rpc = (body) => request(f.baseUrl, `${path}/rpc`, { method: "POST", body });
  const id = `prompt-${"d".repeat(32)}`;
  const prompt = rpc({ type: "prompt", id, message: "fixture" });
  await waitForInput(f.source, /fixture/);
  f.source.output({ type: "compaction_start", reason: "threshold" });
  assert.equal((await prompt).response.status, 504);
  assert.equal((await details()).promptPending, true);
  assert.deepEqual((await details()).promptRpc, { id, status: "pending" });
  assert.equal((await rpc({ type: "prompt", message: "duplicate" })).body.error.code, "prompt_pending");
  assert.equal((await rpc({ type: "get_state", id })).body.error.code, "duplicate_command_id");
  f.source.output({ type: "compaction_end", reason: "threshold", result: { summary: "done" } });
  f.source.output({ type: "response", command: "prompt", id: "other", success: true });
  assert.equal((await details()).activity, "running", "preflight still awaits acknowledgment");
  assert.equal((await f.act()).body.error.code, "conversation_busy");
  f.source.output({ type: "response", command: "prompt", id, success: true });
  assert.deepEqual((await details()).promptRpc, { id, status: "accepted" });
  assert.equal((await request(f.baseUrl, f.route)).response.status, 200);
  assert.equal(f.source.input.match(/"type":"prompt"/g).length, 1);
  const second = `prompt-${"e".repeat(32)}`;
  assert.equal((await rpc({ type: "prompt", id: second, message: "second" })).response.status, 504);
  f.runtime.sessions.get(f.id).uncertainWrite = true;
  f.source.output({ type: "response", command: "prompt", id: second, success: false, error: "Not accepted" });
  assert.deepEqual((await details()).promptRpc, { id: second, status: "failed", error: "Not accepted" });
  assert.equal((await f.act()).body.error.code, "conversation_busy", "unrelated write uncertainty remains");
});

test("truncation survives recovery omission and idle until another assistant response", async (t) => {
  const { baseUrl, children } = await fixture(t);
  const id = await createSession(baseUrl), child = children[0];
  const details = async () => (await request(baseUrl, `/v1/sessions/${id}`)).body.session;
  child.output({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "" }] } });
  child.output({ type: "compaction_end", reason: "overflow", willRetry: false, errorMessage: "Nothing left to compact" });
  child.output({ type: "agent_settled" });
  child.output({ type: "response", command: "get_messages", success: true, data: { messages: [] } });
  assert.equal((await details()).truncated, true);
  child.output({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: "answer" } });
  assert.equal((await details()).truncated, false);
});

test("unpersisted history and capacity limits fail without stopping the source", async (t) => {
  const f = await conversationFixture(t);
  await writeFile(f.path, "corrupt\n");
  assert.equal((await f.act({ action: "revert" })).body.error.code, "history_unavailable");
  await f.persist();
  f.runtime.config.limits.maxSessions = 1;
  assert.equal((await f.act({ action: "revert" })).body.error.code, "session_limit");
  assert.equal(f.source.exited, false);
  assert.equal(f.children.length, 1);
});

test("failed child verification keeps source active and releases the lock", async (t) => {
  const f = await conversationFixture(t, {}, { beforeRead(child, command, f) {
    if (child !== f.source && command.type === "get_state") child.nativeId = RESUME_ID;
  } });
  const result = await f.act({ action: "revert" });
  assert.equal(result.body.error.code, "conversation_changed");
  assert.equal(f.children[1].exited, true);
  assert.equal(f.source.exited, false);
  assert.equal(f.runtime.sessions.size, 1);
  assert.equal(f.runtime.sessions.get(f.id).conversationLocked, false);
});

test("source changes during child preparation are detected before revert stops it", async (t) => {
  const f = await conversationFixture(t, {}, { beforeRead(child, command, f) {
    if (child !== f.source && command.type === "get_entries") f.source.entries[4].message.content = "changed";
  } });
  assert.equal((await f.act({ action: "revert" })).body.error.code, "conversation_changed");
  assert.equal(f.source.exited, false);
  assert.equal(f.children[1].exited, true);
});

test("revert requires confirmed source exit and keeps native ownership after a failed stop", async (t) => {
  const f = await conversationFixture(t);
  const source = f.runtime.sessions.get(f.id), stop = source.stop;
  source.stop = async () => { source.status = "stopping"; };
  try {
    assert.equal((await f.act({ action: "revert" })).body.error.code, "stop_failed");
    assert.equal(source.conversationReplacing, false);
    assert.equal(JSON.parse(source.events.records.at(-1).data).event, "conversation_replace_failed");
    assert.equal(f.runtime.sessions.get(f.id), source);
    assert.equal(f.children[1].exited, true);
    const resume = await request(f.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: f.source.nativeId } });
    assert.equal(resume.body.error.code, "resume_in_use");
    const removed = await request(f.baseUrl, `/v1/sessions/${f.id}`, { method: "DELETE" });
    assert.equal(removed.body.error.code, "stop_failed");
    assert.equal(f.runtime.sessions.get(f.id), source);
  } finally { source.stop = stop; }
});

test("child startup dialogs reject revert without stopping the source", async (t) => {
  const f = await conversationFixture(t, {}, { beforeRead(child, command, f) {
    if (child !== f.source && command.type === "get_state") child.output({ type: "extension_ui_request", id: "startup", method: "confirm" });
  } });
  assert.equal((await f.act({ action: "revert" })).body.error.code, "conversation_busy");
  assert.equal(f.source.exited, false);
  assert.equal(f.children[1].exited, true);
});

test("configuration requires hashed tokens and prevents command/profile escape", () => {
  assert.throws(() => normalizeConfig({ piRpcApi: { auth: { tokens: [] }, profiles: {} } }), /non-empty array/);
  assert.throws(() => normalizeConfig(config({ auth: { tokens: [{ sha256: "plaintext", scopes: ["*"] }] } })), /SHA-256/);
  assert.throws(() => normalizeConfig(config({ allowedCommands: ["prompt", "switch_session"] })), /forbidden command/);
  assert.ok(normalizeConfig(config({ allowedCommands: ["prompt", "bash"] })).profiles.get("default").allowedCommands.has("bash"));
  assert.throws(() => normalizeConfig(config({ profiles: { default: { cwd: "relative" } } })), /absolute path/);
  for (const argument of [
    "--continue", "-c", "--fork", "--mode=rpc", "--name", "-n", "--no-session",
    "--resume", "-r", "--session=other", "--session-id", "--session-id=other", "--session-dir=/tmp",
  ]) {
    assert.throws(() => normalizeConfig(config({ profiles: { default: { cwd: "/workspace", args: [argument] } } })), /supervisor-owned/);
  }
  const referenced = config({
    auth: { tokens: [{ sha256Env: "PI_RPC_TOKEN_SHA256", scopes: ["sessions:read"] }] },
    profiles: { default: { cwd: "/workspace", envReferences: { API_TOKEN: "PROFILE_API_TOKEN" } } },
  });
  const normalized = normalizeConfig(referenced, {
    PI_RPC_TOKEN_SHA256: TOKEN_HASH,
    PROFILE_API_TOKEN: "runtime-secret",
  });
  assert.equal(normalized.tokens[0].digest.toString("hex"), TOKEN_HASH);
  assert.equal(normalized.profiles.get("default").env.API_TOKEN, "runtime-secret");
  assert.equal(JSON.stringify(referenced).includes("runtime-secret"), false);
  assert.throws(() => normalizeConfig(referenced, {}), /requires environment variable PI_RPC_TOKEN_SHA256/);
  assert.throws(() => normalizeConfig(config({
    auth: { tokens: [{ sha256Env: "PI_RPC_TOKEN_SHA256", scopes: ["sessions:read"] }] },
    profiles: { default: { cwd: "/workspace", envReferences: { LEAK: "PI_RPC_TOKEN_SHA256" } } },
  }), { PI_RPC_TOKEN_SHA256: TOKEN_HASH }), /must not expose an RPC authentication variable/);
});

test("configuration rejects unknown keys, scopes, and overlapping profile session directories", () => {
  const cases = [
    [() => { const value = config(); value.unknown = true; return value; }, /runtime config contains unknown key unknown/],
    [() => { const value = config(); value.piRpcApi.unknown = true; return value; }, /piRpcApi contains unknown key unknown/],
    [() => { const value = config(); value.piRpcApi.auth.unknown = true; return value; }, /piRpcApi.auth contains unknown key unknown/],
    [() => { const value = config(); value.piRpcApi.auth.tokens[0].unknown = true; return value; }, /tokens\[0\] contains unknown key unknown/],
    [() => { const value = config(); value.piRpcApi.profiles.default.unknown = true; return value; }, /profiles.default contains unknown key unknown/],
    [() => { const value = config(); value.piRpcApi.limits.unknown = 1; return value; }, /limits contains unknown key unknown/],
  ];
  for (const [makeConfig, pattern] of cases) assert.throws(() => normalizeConfig(makeConfig()), pattern);
  assert.throws(() => normalizeConfig(config({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["unknown"] }] } })), /unknown scope/);
  assert.throws(() => normalizeConfig(config({
    profiles: {
      first: { cwd: "/workspace", sessionDir: "/sessions" },
      second: { cwd: "/workspace", sessionDir: "/sessions/nested" },
    },
  })), /must not overlap/);
  assert.throws(() => normalizeConfig(config({ profiles: { default: { cwd: "/workspace", sessionDir: "/sessions/../other" } } })), /must be normalized/);
});

test("raw token environment references are hashed and cannot leak to Pi children", () => {
  const cfg = config({ auth: { tokens: [{ tokenEnv: "WEB_PASSWORD", scopes: ALL_SCOPES }] } });
  const normalized = normalizeConfig(cfg, { WEB_PASSWORD: TOKEN });
  assert.equal(normalized.tokens[0].digest.toString("hex"), TOKEN_HASH);
  assert.equal(JSON.stringify(normalized).includes(TOKEN), false);
  assert.throws(() => normalizeConfig(cfg, {}), /requires a non-empty printable token/);
  assert.throws(() => normalizeConfig(cfg, { WEB_PASSWORD: "has spaces" }), /without whitespace/);
  cfg.piRpcApi.auth.tokens[0].sha256Env = "HASH";
  assert.throws(() => normalizeConfig(cfg), /exactly one/);
  delete cfg.piRpcApi.auth.tokens[0].sha256Env;
  cfg.piRpcApi.profiles.default.envReferences = { LEAK: "WEB_PASSWORD" };
  assert.throws(() => normalizeConfig(cfg, { WEB_PASSWORD: TOKEN }), /must not expose an RPC authentication variable/);
});

test("login page module graph and remember-me markup stay deployable", async (t) => {
  const { baseUrl } = await fixture(t);
  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="remember-token"/);
  assert.match(html, /<dialog id="login-dialog" open/);

  assert.match(html, /Remember on this device/);
  assert.match(html, /src="\.\/app\.mjs"/);
  const app = await fetch(`${baseUrl}/app.mjs`);
  assert.equal(app.status, 200);
  const appText = await app.text();
  assert.match(appText, /auth-storage\.mjs/);
  const auth = await fetch(`${baseUrl}/auth-storage.mjs`);
  assert.equal(auth.status, 200);
  assert.match(auth.headers.get("content-type") || "", /javascript/);
  assert.match(await auth.text(), /STORAGE_KEY/);
  const wrong = await request(baseUrl, "/v1/sessions", { auth: false, headers: { Authorization: "Bearer wrong-token" } });
  assert.equal(wrong.response.status, 401);
  const ok = await request(baseUrl, "/v1/sessions");
  assert.equal(ok.response.status, 200);
  assert.ok(Array.isArray(ok.body.sessions));
});

test("frontend module graph stays on the public web asset allowlist", async (t) => {
  const { baseUrl } = await fixture(t);
  const app = readFileSync(new URL("../web/app.mjs", import.meta.url), "utf8");
  const imports = [...app.matchAll(/from "\.\/([^"]+)"/g)].map((match) => match[1]);
  assert.ok(imports.includes("auth-storage.mjs"), "app.mjs imports auth-storage");
  for (const file of imports) {
    const response = await fetch(`${baseUrl}/${file}`);
    assert.equal(response.status, 200, `WEB_ASSETS must serve /${file}`);
    await response.arrayBuffer();
  }
});

test("web assets are public and allowlisted without weakening API authentication or CSP", async (t) => {
  const { baseUrl } = await fixture(t);
  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(page.headers.get("content-security-policy"), /img-src 'self' data: blob:;/);
  assert.match(page.headers.get("content-security-policy"), /frame-src blob:;/);
  const html = await page.text();
  assert.match(html, /Pi agent/);
  // Browsers enforce the meta policy in addition to the response header.
  const metaCsp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/i)?.[1];
  assert.match(metaCsp, /img-src 'self' data: blob:;/);
  assert.match(metaCsp, /frame-src blob:;/);
  for (const asset of ["app.mjs", "transport.mjs", "markdown.mjs", "subagents.mjs", "sidebar.mjs", "attention.mjs", "tool-display.mjs", "commands.mjs", "thinking.mjs", "attachments.mjs", "prompt-history.mjs", "session-title.mjs", "model-visibility.mjs", "auth-storage.mjs", "downloads.mjs", "file-preview.mjs", "styles.css", "icon.svg"]) {
    const response = await fetch(`${baseUrl}/${asset}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    await response.arrayBuffer();
  }
  const head = await fetch(baseUrl, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  for (const path of ["/runtime.mjs", "/history.mjs", "/web/README.md", "/README.md", "/browser-smoke.mjs", "/auth-storage.test.mjs", "/file-preview.test.mjs", "/%2e%2e%2fruntime.mjs"]) {
    assert.equal((await request(baseUrl, path, { auth: false })).response.status, 404);
  }
  const api = await request(baseUrl, "/v1/sessions", { auth: false });
  assert.equal(api.response.status, 401);
  assert.equal(api.response.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
  const crossOrigin = await fetch(baseUrl, { headers: { Origin: "https://untrusted.example" } });
  assert.equal(crossOrigin.status, 403);
  await crossOrigin.arrayBuffer();
});

test("history is scoped and restricted to a configured profile", async (t) => {
  const { baseUrl } = await fixture(t);
  assert.equal((await request(baseUrl, "/v1/history?profile=default", { auth: false })).response.status, 401);
  assert.equal((await request(baseUrl, "/v1/history?profile=../../etc")).response.status, 400);
  const result = await request(baseUrl, "/v1/history?profile=default");
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body, { sessions: [], truncated: false });
  const limited = await fixture(t, config({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["sessions:write"] }] } }));
  assert.equal((await request(limited.baseUrl, "/v1/history?profile=default")).response.status, 403);
});

test("new sessions own a native ID immediately and cannot be resumed concurrently", async (t) => {
  const { baseUrl, spawns, children } = await fixture(t, config({ profiles: {
    default: { cwd: "/workspace", sessionDir: "/sessions" },
    other: { cwd: "/workspace", sessionDir: "/other-sessions" },
  } }));
  const id = await createSession(baseUrl, { profile: "default", name: "UI session" });
  const meta = (await request(baseUrl, `/v1/sessions/${id}`)).body.session;
  assert.equal(meta.nativeSessionId, id);
  assert.equal(meta.name, "UI session");
  assert.equal(meta.cwd, "/workspace");
  assert.equal(meta.latestEventId, 1);
  assert.ok(spawns[0].args.includes("--session-id"));
  assert.equal(spawns[0].args[spawns[0].args.indexOf("--session-id") + 1], id);
  const duplicate = await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: id } });
  assert.equal(duplicate.response.status, 409);
  const crossProfile = await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "other", resume: id } });
  assert.equal(crossProfile.response.status, 409);
  children[0].output({ type: "extension_ui_request", id: "confirm-1", method: "confirm", title: "Approve?" });
  const answered = await request(baseUrl, `/v1/sessions/${id}/ui`, { method: "POST", body: { id: "confirm-1", confirmed: false } });
  assert.equal(answered.response.status, 202);
  const after = (await request(baseUrl, `/v1/sessions/${id}`)).body.session;
  assert.equal(after.latestEventId, 3);
  assert.deepEqual(after.pendingUi, []);
});

test("runtime resolves the configured executable to the immutable Nix store", () => {
  assert.throws(() => normalizeConfig(config({ executable: "pi" })), /absolute path/);
  assert.throws(() => createRuntime(config(), { spawn() {}, realpath: () => "/tmp/pi" }), /immutable Nix store path/);
  assert.throws(() => createRuntime(config(), { spawn() {}, realpath: () => { throw new Error("missing"); } }), /could not be resolved: missing/);
});

test("liveness and readiness are public and all responses receive security headers", async (t) => {
  const { baseUrl } = await fixture(t);
  const live = await request(baseUrl, "/health/live", { auth: false });
  assert.equal(live.response.status, 200);
  assert.deepEqual(live.body, { status: "alive" });
  const ready = await request(baseUrl, "/health/ready", { auth: false });
  assert.equal(ready.response.status, 200);
  assert.deepEqual(ready.body, { status: "ready" });
  assert.equal(ready.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(ready.response.headers.get("x-frame-options"), "DENY");
  assert.equal(ready.response.headers.get("cache-control"), "no-store");
  const obsolete = await request(baseUrl, "/health", { auth: false });
  assert.equal(obsolete.response.status, 404);

  const missing = await request(baseUrl, "/v1/profiles", { auth: false });
  assert.equal(missing.response.status, 401);
  assert.equal(missing.response.headers.get("www-authenticate"), 'Bearer realm="pi-rpc-runtime"');
  const wrong = await request(baseUrl, "/v1/profiles", { token: "wrong" });
  assert.equal(wrong.response.status, 401);
});

test("scopes and browser origins are enforced", async (t) => {
  const limited = "write-token";
  const cfg = config({
    auth: { tokens: [{ sha256: createHash("sha256").update(limited).digest("hex"), scopes: ["sessions:write"] }] },
  });
  const { baseUrl } = await fixture(t, cfg);
  const denied = await request(baseUrl, "/v1/profiles", { token: limited });
  assert.equal(denied.response.status, 403);
  assert.equal(denied.body.error.code, "insufficient_scope");

  const originDenied = await request(baseUrl, "/health/ready", { auth: false, headers: { Origin: "https://evil.example" } });
  assert.equal(originDenied.response.status, 403);
  const originAllowed = await request(baseUrl, "/health/ready", { auth: false, headers: { Origin: "https://client.example" } });
  assert.equal(originAllowed.response.headers.get("access-control-allow-origin"), "https://client.example");
});

test("session creation uses an isolated environment and exact profile-owned resume IDs", async (t) => {
  process.env.RUNTIME_SECRET_LEAK = "must-not-reach-child";
  t.after(() => { delete process.env.RUNTIME_SECRET_LEAK; });
  const directory = await mkdtemp(join(tmpdir(), "pi-resume-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, `2026-09-09_${RESUME_ID}.jsonl`);
  await writeFile(file, `${JSON.stringify({ type: "session", id: RESUME_ID, cwd: "/workspace" })}\n`);
  const { baseUrl, spawns } = await fixture(t, config({ profiles: { default: {
    cwd: "/workspace", sessionDir: directory, args: ["--approve"], env: { PROFILE_VALUE: "yes" },
  } } }));
  const invalid = await request(baseUrl, "/v1/sessions", {
    method: "POST",
    body: { profile: "default", resume: "../../secret" },
  });
  assert.equal(invalid.response.status, 400);
  assert.equal(spawns.length, 0);

  const partial = await request(baseUrl, "/v1/sessions", {
    method: "POST",
    body: { profile: "default", resume: "abc-123" },
  });
  assert.equal(partial.response.status, 400);

  const id = await createSession(baseUrl, { profile: "default", resume: RESUME_ID, name: "Review" });
  assert.match(id, /^[0-9a-f-]{36}$/i);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].file, "/nix/store/00000000000000000000000000000000-pi/bin/pi");
  assert.deepEqual(spawns[0].args, [
    "--mode", "rpc", "--session-dir", directory, "--session", file, "--name", "Review", "--approve",
  ]);
  assert.equal(spawns[0].options.cwd, "/workspace");
  assert.deepEqual(spawns[0].options.env, {
    PI_AGENTBOX_RPC: "1",
    HOME: "/home/agent",
    XDG_CONFIG_HOME: "/home/agent/.config",
    XDG_CACHE_HOME: "/home/agent/.cache",
    USER: "agent",
    LOGNAME: "agent",
    SHELL: "/bin/bash",
    PATH: "/run/wrappers/bin:/home/agent/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/home/agent/.local/bin:/home/agent/.bun/bin:/home/agent/.cargo/bin:/bin:/usr/bin:/usr/local/bin",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TERM: "xterm-256color",
    TMPDIR: "/tmp",
    SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    NIX_SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    PROFILE_VALUE: "yes",
  });
  assert.deepEqual(spawns[0].options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(spawns[0].options.detached, process.platform !== "win32");

  const duplicate = await request(baseUrl, "/v1/sessions", {
    method: "POST",
    body: { profile: "default", resume: RESUME_ID },
  });
  assert.equal(duplicate.response.status, 409);
  assert.equal(spawns.length, 1);
});

test("unknown resume IDs fail before spawning and concurrent resumes are reserved", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-resume-race-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { baseUrl, spawns } = await fixture(t, config({ profiles: { default: { cwd: "/workspace", sessionDir: directory } } }));
  const options = { method: "POST", body: { profile: "default", resume: RESUME_ID } };
  assert.equal((await request(baseUrl, "/v1/sessions", options)).response.status, 404);
  assert.equal(spawns.length, 0);
  await writeFile(join(directory, `${RESUME_ID}.jsonl`), `${JSON.stringify({ type: "session", id: RESUME_ID, cwd: "/workspace" })}\n`);
  const results = await Promise.all([request(baseUrl, "/v1/sessions", options), request(baseUrl, "/v1/sessions", options)]);
  assert.deepEqual(results.map((result) => result.response.status).sort(), [201, 409]);
  assert.equal(spawns.length, 1);
});

test("large read snapshots stay out of SSE replay even when larger than the ring", async (t) => {
  const { baseUrl, runtime, children } = await fixture(t, config({
    allowedCommands: ["get_messages"], limits: { maxRecordBytes: 256 * 1024, maxEventBytes: 1024 },
  }));
  const id = await createSession(baseUrl);
  const reading = request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "get_messages", id: "snapshot" } });
  await waitForInput(children[0], /snapshot/);
  children[0].output({ id: "snapshot", type: "response", command: "get_messages", success: true, data: { messages: [{ role: "user", content: "x".repeat(128 * 1024) }] } });
  assert.equal((await reading).response.status, 200);
  const session = runtime.sessions.get(id);
  assert.equal(session.events.nextId, 2);
  assert.equal(session.events.records.length, 1);
  assert.equal(session.events.records[0].id, 1);
});

test("oversized correlated reads drain without killing Pi and subsequent RPC still works", async (t) => {
  const { baseUrl, runtime, children } = await fixture(t, config({ allowedCommands: ["get_messages", "get_state"] }));
  const id = await createSession(baseUrl);
  const child = children[0];
  const reading = request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "get_messages", id: "oversized" } });
  await waitForInput(child, /oversized/);
  child.stdout.write('{"id":"oversized","type":"response","command":"get_messages","success":true,"data":{"messages":["');
  child.stdout.write("x".repeat(2048));
  const result = await reading;
  assert.equal(result.response.status, 413);
  assert.equal(result.body.error.code, "snapshot_too_large");
  child.stdout.write("x".repeat(8192));
  child.stdout.write('"]}}\n');
  assert.equal(runtime.sessions.get(id).status, "running");
  assert.deepEqual(child.signals, []);
  const state = request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "get_state", id: "after-large" } });
  await waitForInput(child, /after-large/);
  child.output({ id: "after-large", type: "response", command: "get_state", success: true, data: {} });
  assert.equal((await state).response.status, 200);
});

test("timed-out oversized reads retain bounded correlation and do not kill Pi", async (t) => {
  const { baseUrl, runtime, children } = await fixture(t, config({
    allowedCommands: ["get_messages", "get_state", "abort"],
    limits: { maxPendingCommands: 1, commandTimeoutMs: 30 },
  }));
  const id = await createSession(baseUrl), child = children[0];
  const result = await request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "get_messages", id: "late" } });
  assert.equal(result.response.status, 504);
  assert.equal(runtime.sessions.get(id).lateReads.size, 1);
  const more = await request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "get_state" } });
  assert.equal(more.response.status, 429);
  child.stdout.write(`{"id":"late","type":"response","command":"get_messages","success":true,"data":{"messages":["${"x".repeat(4096)}"]}}\n`);
  assert.equal(runtime.sessions.get(id).status, "running");
  assert.equal(runtime.sessions.get(id).lateReads.size, 0);
  const state = request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "get_state", id: "recovered" } });
  await waitForInput(child, /recovered/);
  child.output({ id: "recovered", type: "response", command: "get_state", success: true, data: {} });
  assert.equal((await state).response.status, 200);
  assert.deepEqual(child.signals, []);
});

test("manual compact is gated by profile and Pi activity, and a late reply settles a single dispatch", async (t) => {
  const { baseUrl, runtime, children } = await fixture(t, config({
    allowedCommands: ["compact", "get_state", "get_entries", "prompt", "abort"],
    profiles: { limited: { cwd: "/workspace", allowedCommands: ["get_state"] } },
    limits: { commandTimeoutMs: 75 },
  }));
  const limited = await createSession(baseUrl, { profile: "limited" });
  assert.equal((await request(baseUrl, `/v1/sessions/${limited}`)).body.session.compactAllowed, false);
  assert.equal((await request(baseUrl, `/v1/sessions/${limited}/rpc`, { method: "POST", body: { type: "compact" } })).response.status, 403);
  assert.equal(children[0].input, "");
  const id = await createSession(baseUrl), child = children[1], session = runtime.sessions.get(id);
  const endpoint = `/v1/sessions/${id}`;
  const details = async () => (await request(baseUrl, endpoint)).body.session;
  const rpc = (body) => request(baseUrl, `${endpoint}/rpc`, { method: "POST", body });
  assert.equal((await details()).compactAllowed, true);
  child.output({ type: "agent_start" });
  assert.equal((await rpc({ type: "compact" })).body.error.code, "compaction_busy");
  child.output({ type: "agent_settled" });
  child.output({ type: "queue_update", steering: [], followUp: ["queued"] });
  assert.equal((await rpc({ type: "compact" })).body.error.code, "compaction_busy");
  child.output({ type: "queue_update", steering: [], followUp: [] });
  const compactId = `compact-${"a".repeat(32)}`;
  const response = rpc({ type: "compact", id: compactId, customInstructions: "Focus on tests" });
  await waitForInput(child, /Focus on tests/);
  child.output({ type: "compaction_start", reason: "manual" });
  const timeout = await response;
  assert.equal(timeout.response.status, 504);
  assert.equal(timeout.body.error.code, "pi_timeout");
  assert.equal((await details()).compacting, true);
  assert.deepEqual((await details()).compactRpc, { id: compactId, status: "pending" });
  assert.equal((await rpc({ type: "compact" })).body.error.code, "compaction_busy");
  assert.equal((await rpc({ type: "prompt", message: "must not interrupt" })).body.error.code, "compaction_busy");
  assert.equal((await request(baseUrl, `${endpoint}/conversation`)).body.error.code, "conversation_busy");
  assert.equal(child.input.trim().split("\n").length, 1, "the request is never retried");
  const result = { summary: "Fixture summary" };
  child.output({ type: "compaction_end", reason: "manual", result, aborted: false });
  child.output({ type: "response", command: "compact", id: compactId, success: true, data: result });
  const settled = await details();
  assert.equal(settled.compacting, false);
  assert.equal(settled.lastCompaction, "succeeded");
  assert.deepEqual(settled.compactRpc, { id: compactId, status: "succeeded" });
  assert.equal(session.uncertainWrite, false);
  assert.ok(session.events.records.some(({ data }) => JSON.parse(data).id === compactId), "the late response is also visible on SSE");
});

test("compaction metadata distinguishes automatic failure, cancellation, and a late RPC rejection", async (t) => {
  const diagnostics = [];
  const { baseUrl, children } = await fixture(t, config({ allowedCommands: ["compact", "abort"], limits: { commandTimeoutMs: 50 } }), {
    diagnostics: { record: (event, fields) => diagnostics.push({ event, ...fields }) },
  });
  const id = await createSession(baseUrl), child = children[0], endpoint = `/v1/sessions/${id}`;
  const details = async () => (await request(baseUrl, endpoint)).body.session;
  const rpc = (body) => request(baseUrl, `${endpoint}/rpc`, { method: "POST", body });
  child.output({ type: "compaction_start", reason: "threshold" });
  assert.equal((await details()).compacting, true);
  child.output({ type: "compaction_end", reason: "threshold", aborted: false, errorMessage: "Fixture provider timeout" });
  assert.equal((await details()).lastCompaction, "failed");
  assert.equal(diagnostics.find(({ event }) => event === "compaction_end")?.success, false);
  const compactId = `compact-${"b".repeat(32)}`;
  const pending = rpc({ type: "compact", id: compactId });
  await waitForInput(child, /"type":"compact"/);
  assert.equal((await pending).response.status, 504);
  const abort = rpc({ type: "abort", id: "abort-compact" });
  await waitForInput(child, /abort-compact/);
  child.output({ type: "compaction_start", reason: "manual" });
  child.output({ type: "compaction_end", reason: "manual", aborted: true });
  child.output({ type: "response", command: "compact", id: compactId, success: false, error: "Compaction cancelled" });
  child.output({ type: "response", command: "abort", id: "abort-compact", success: true });
  assert.equal((await abort).response.status, 200);
  assert.deepEqual((await details()).compactRpc, { id: compactId, status: "aborted" });
  assert.equal((await details()).lastCompaction, "aborted");
  const rejectedId = `compact-${"c".repeat(32)}`;
  assert.equal((await rpc({ type: "compact", id: rejectedId })).response.status, 504);
  child.output({ type: "response", command: "compact", id: rejectedId, success: false, error: "Already compacted" });
  assert.deepEqual((await details()).compactRpc, { id: rejectedId, status: "failed", error: "Already compacted" });
});

test("shutdown detaches backpressured streams before Pi emits its final events", async (t) => {
  const { baseUrl, runtime } = await fixture(t);
  const id = await createSession(baseUrl), session = runtime.sessions.get(id);
  const client = new EventEmitter();
  client.writableLength = 100;
  client.writableEnded = false;
  client.destroyed = false;
  client.write = () => { assert.equal(client.writableEnded, false); return false; };
  client.end = () => { client.writableEnded = true; client.emit("finish"); };
  client.destroy = () => { client.destroyed = true; client.emit("close"); };
  session.addSseClient(client, 0);
  await runtime.close();
  assert.equal(client.writableEnded, true);
  assert.equal(session.clients.size, 0);
  assert.equal(session.writeSse(client, ": cannot write after end\n\n"), false);
});

test("idle SSE subscriptions send body bytes immediately without advancing the replay cursor", async (t) => {
  const { baseUrl, runtime } = await fixture(t, config({ limits: { sseHeartbeatMs: 60_000 } }));
  const id = await createSession(baseUrl);
  const session = runtime.sessions.get(id);
  const cursor = session.metadata().latestEventId;
  assert.equal(cursor, 1);
  // There is nothing to replay. Both initial attachment and reconnection must
  // yield a body without waiting for Pi activity or the periodic heartbeat.
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1000);
    try {
      const response = await fetch(`${baseUrl}/v1/sessions/${id}/events?after=${cursor}`, {
        headers: { Authorization: `Bearer ${TOKEN}` }, signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/event-stream/);
      const reader = response.body.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.equal(new TextDecoder().decode(first.value), ": connected\n\n");
      assert.equal(session.metadata().latestEventId, cursor);
      assert.equal(session.events.records.length, 1);
      await reader.cancel();
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
});

test("SSE tolerates ordinary write backpressure and bounds a stalled client's buffer", async (t) => {
  const { baseUrl, runtime } = await fixture(t, config({ limits: { maxRecordBytes: 256 * 1024, maxEventBytes: 256 * 1024 } }));
  const id = await createSession(baseUrl);
  const session = runtime.sessions.get(id);
  session.publish({ type: "message_end", message: { content: "x".repeat(128 * 1024) } });
  const client = new EventEmitter();
  client.writableLength = 0;
  client.destroyed = false;
  client.end = () => { throw new Error("backpressure must not end the stream"); };
  client.destroy = () => { client.destroyed = true; client.emit("close"); };
  const frames = [];
  client.write = (data) => { frames.push(data); client.writableLength += Buffer.byteLength(data); return false; };
  session.addSseClient(client, 0);
  assert.equal(session.clients.has(client), true);
  assert.equal(client.destroyed, false);
  assert.equal(frames[0], ": connected\n\n");
  assert.equal(frames.length, 3);
  // Model a drain, then verify live delivery remains connected.
  client.writableLength = 0;
  session.publish({ type: "agent_end" });
  assert.equal(frames.length, 4);
  assert.equal(client.destroyed, false);
  client.writableLength = 512 * 1024;
  session.publish({ type: "agent_start" });
  assert.equal(client.destroyed, true);
  assert.equal(session.clients.has(client), false);
});

test("resume is disabled without a profile-owned session directory", async (t) => {
  const cfg = config({ profiles: { default: { cwd: "/workspace" } } });
  const { baseUrl, spawns } = await fixture(t, cfg);
  const result = await request(baseUrl, "/v1/sessions", {
    method: "POST",
    body: { profile: "default", resume: RESUME_ID },
  });
  assert.equal(result.response.status, 400);
  assert.equal(result.body.error.code, "invalid_resume");
  assert.equal(spawns.length, 0);
});

test("read RPC commands require read scope and mutating commands require write scope", async (t) => {
  const readToken = "read-token";
  const writeToken = "write-token";
  const cfg = config({
    auth: {
      tokens: [
        { sha256: TOKEN_HASH, scopes: ALL_SCOPES },
        { sha256: createHash("sha256").update(readToken).digest("hex"), scopes: ["sessions:read"] },
        { sha256: createHash("sha256").update(writeToken).digest("hex"), scopes: ["sessions:write"] },
      ],
    },
  });
  const { baseUrl, children } = await fixture(t, cfg);
  const id = await createSession(baseUrl);

  const writeRead = await request(baseUrl, `/v1/sessions/${id}/rpc`, {
    method: "POST", token: writeToken, body: { type: "get_state" },
  });
  assert.equal(writeRead.response.status, 403);
  assert.equal(children[0].input, "");

  const readPromise = request(baseUrl, `/v1/sessions/${id}/rpc`, {
    method: "POST", token: readToken, body: { type: "get_state" },
  });
  await waitForInput(children[0], /"type":"get_state"/);
  const readCommand = JSON.parse(children[0].input.trim());
  children[0].output({ type: "response", id: readCommand.id, command: "get_state", success: true });
  assert.equal((await readPromise).response.status, 200);

  const readWrite = await request(baseUrl, `/v1/sessions/${id}/rpc`, {
    method: "POST", token: readToken, body: { type: "prompt", message: "hello" },
  });
  assert.equal(readWrite.response.status, 403);
});

test("allowed commands use LF JSON framing and correlated responses", async (t) => {
  const { baseUrl, children } = await fixture(t);
  const id = await createSession(baseUrl);
  const responsePromise = request(baseUrl, `/v1/sessions/${id}/rpc`, {
    method: "POST",
    body: { id: "client-1", type: "get_state" },
  });
  await waitForInput(children[0], /\n$/);
  assert.equal(children[0].input, '{"id":"client-1","type":"get_state"}\n');
  children[0].stdout.write('{"type":"response","id":"client-1","command":"get_state",');
  children[0].stdout.write('"success":true}\n');
  const result = await responsePromise;
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body, { type: "response", id: "client-1", command: "get_state", success: true });

  const generatedPromise = request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type: "abort" } });
  await waitForInput(children[0], /"type":"abort","id":"runtime-/);
  const generated = JSON.parse(children[0].input.trim().split("\n").at(-1));
  children[0].output({ type: "response", id: generated.id, command: "abort", success: true });
  const generatedResult = await generatedPromise;
  assert.equal("id" in generatedResult.body, false);
});

test("forbidden and unknown commands never reach Pi", async (t) => {
  const { baseUrl, children } = await fixture(t);
  const id = await createSession(baseUrl);
  const before = children[0].input;
  for (const type of ["switch_session", "not_a_command", "export_html"]) {
    const result = await request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { type } });
    assert.equal(result.response.status, 403);
    assert.equal(result.body.error.code, "command_forbidden");
  }
  assert.equal(children[0].input, before);
});

test("user bash RPC commands are allowed by default for OpenCode-style !", async (t) => {
  const cfg = config({ allowedCommands: undefined });
  assert.ok(normalizeConfig(cfg).profiles.get("default").allowedCommands.has("bash"));
  assert.equal(internals.HARD_FORBIDDEN_COMMANDS.has("bash"), false);
  const { baseUrl, children } = await fixture(t, cfg);
  const id = await createSession(baseUrl);
  const promise = request(baseUrl, `/v1/sessions/${id}/rpc`, {
    method: "POST",
    body: { type: "bash", command: "echo hi", excludeFromContext: true },
  });
  await waitForInput(children[0], /"type":"bash"/);
  const forwarded = JSON.parse(children[0].input.trim().split("\n").at(-1));
  assert.equal(forwarded.type, "bash");
  assert.equal(forwarded.command, "echo hi");
  assert.equal(forwarded.excludeFromContext, true);
  children[0].output({
    type: "response",
    id: forwarded.id,
    command: "bash",
    success: true,
    data: { output: "hi\n", exitCode: 0, cancelled: false, truncated: false },
  });
  const result = await promise;
  assert.equal(result.response.status, 200);
  assert.equal(result.body.success, true);
  assert.equal(result.body.data.output, "hi\n");
});

test("strict LF records preserve Unicode separators and protocol faults kill the child", async (t) => {
  const { baseUrl, children } = await fixture(t);
  const id = await createSession(baseUrl);
  children[0].output({ type: "notice", text: "one\u2028two\u2029three" }, "\r\n");
  await new Promise((resolve) => setImmediate(resolve));
  const details = await request(baseUrl, `/v1/sessions/${id}`);
  assert.equal(details.body.session.status, "running");

  children[0].stdout.write("not-json\n");
  await once(children[0], "exit");
  assert.deepEqual(children[0].signals, ["SIGKILL"]);
  const failed = await request(baseUrl, `/v1/sessions/${id}`);
  assert.equal(failed.body.session.status, "failed");
  assert.ok(failed.body.session.exit);
});

test("stderr and event history are bounded and SSE reports replay gaps", async (t) => {
  const cfg = config({ limits: { maxEvents: 2, maxEventBytes: 1024, maxStderrBytes: 1024 } });
  const { baseUrl, children } = await fixture(t, cfg);
  const id = await createSession(baseUrl);
  children[0].stderr.write(`discard-${"x".repeat(1100)}-tail`);
  children[0].output({ type: "event", n: 1 });
  children[0].output({ type: "event", n: 2 });
  children[0].output({ type: "event", n: 3 });
  await new Promise((resolve) => setImmediate(resolve));
  const details = await request(baseUrl, `/v1/sessions/${id}`);
  assert.ok(Buffer.byteLength(details.body.session.stderr) <= 1024 + 3);
  assert.match(details.body.session.stderr, /-tail$/);

  const controller = new AbortController();
  const stream = await fetch(`${baseUrl}/v1/sessions/${id}/events`, {
    headers: { Authorization: `Bearer ${TOKEN}`, "Last-Event-ID": "1" },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  const { value } = await stream.body.getReader().read();
  const replay = new TextDecoder().decode(value);
  assert.match(replay, /event: reset/);
  assert.match(replay, /oldestEventId/);
  assert.match(replay, /"n":3/);
  assert.doesNotMatch(replay, /"n":1/);
  controller.abort();
});

for (const cursor of ["zero evicted", "future", "valid boundary"]) {
  test(`SSE replay handles ${cursor} cursor`, { timeout: 5_000 }, async (t) => {
    const { baseUrl, children, runtime } = await fixture(t, config({ limits: { maxEvents: 2 } }));
    const id = await createSession(baseUrl);
    for (let n = 1; n <= 3; n++) children[0].output({ type: "event", n });
    await new Promise((resolve) => setImmediate(resolve));
    const session = runtime.sessions.get(id);
    const oldest = session.events.records[0].id;
    const latest = session.events.nextId - 1;
    assert.ok(oldest > 1, "early events have been evicted");
    const afterId = cursor === "zero evicted" ? 0 : cursor === "future" ? latest + 1 : oldest - 1;
    const controller = new AbortController();
    t.after(() => controller.abort());
    try {
      const stream = await fetch(`${baseUrl}/v1/sessions/${id}/events`, {
        headers: { Authorization: `Bearer ${TOKEN}`, "Last-Event-ID": String(afterId) },
        signal: controller.signal,
      });
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      let replay = "";
      const expectedEnd = cursor === "future" ? `data: ${JSON.stringify({ oldestEventId: oldest })}\n\n` : `data: ${session.events.records.at(-1).data}\n\n`;
      while (!replay.includes(expectedEnd)) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        replay += decoder.decode(value, { stream: true });
      }
      if (cursor === "valid boundary") {
        assert.doesNotMatch(replay, /event: reset/);
      } else {
        assert.match(replay, /event: reset/);
        assert.ok(replay.includes(`data: ${JSON.stringify({ oldestEventId: oldest })}\n\n`));
      }
      if (cursor === "future") {
        assert.doesNotMatch(replay, /event: pi/);
      } else {
        assert.match(replay, /"n":2/);
        assert.match(replay, /"n":3/);
        assert.doesNotMatch(replay, /"n":1/);
      }
      assert.equal(session.status, "running");
    } finally {
      controller.abort();
    }
  });
}

test("extension dialogs only accept method-correct, single-use responses", async (t) => {
  const { baseUrl, children } = await fixture(t);
  const id = await createSession(baseUrl);
  children[0].output({ type: "extension_ui_request", id: "select-1", method: "select", title: "Choose", options: ["A", "B"] });
  await new Promise((resolve) => setImmediate(resolve));

  const invalid = await request(baseUrl, `/v1/sessions/${id}/ui`, {
    method: "POST",
    body: { id: "select-1", value: "C" },
  });
  assert.equal(invalid.response.status, 400);
  const ambiguous = await request(baseUrl, `/v1/sessions/${id}/ui`, {
    method: "POST",
    body: { id: "select-1", value: "B", confirmed: true },
  });
  assert.equal(ambiguous.response.status, 400);
  const accepted = await request(baseUrl, `/v1/sessions/${id}/ui`, {
    method: "POST",
    body: { id: "select-1", value: "B" },
  });
  assert.equal(accepted.response.status, 202);
  assert.match(children[0].input, /{"type":"extension_ui_response","id":"select-1","value":"B"}\n$/);
  const replay = await request(baseUrl, `/v1/sessions/${id}/ui`, {
    method: "POST",
    body: { id: "select-1", value: "A" },
  });
  assert.equal(replay.response.status, 404);

  children[0].output({ type: "extension_ui_request", id: "confirm-1", method: "confirm", title: "Wait", timeout: 20 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const expired = await request(baseUrl, `/v1/sessions/${id}/ui`, {
    method: "POST",
    body: { id: "confirm-1", confirmed: true },
  });
  assert.equal(expired.response.status, 404);
});

test("child approvals show parent-owned identity and route single-use responses", async (t) => {
  const { baseUrl, children, runtime } = await fixture(t);
  const id = await createSession(baseUrl);
  const owner = { version: 1, toolCallId: "task-call", taskId: "pi-workflow-child", role: "scout", requestId: "approval-id" };
  children[0].output({ type: "extension_ui_request", id: "child-dialog", method: "select", title: `Pi child approval ${JSON.stringify(owner)}\nread: README.md`, options: ["Allow once", "Deny"], timeout: 1000 });
  const { body } = await request(baseUrl, `/v1/sessions/${id}`);
  assert.equal(body.session.pendingUi[0].title, "Approve subagent scout?");
  assert.equal(body.session.pendingUi[0].message, "pi-workflow-child\nread: README.md");
  assert.equal(body.session.pendingUi[0].timeout, 1000);
  const accepted = await request(baseUrl, `/v1/sessions/${id}/ui`, { method: "POST", body: { id: "child-dialog", value: "Allow once" } });
  assert.equal(accepted.response.status, 202);
  assert.match(children[0].input, /"id":"child-dialog","value":"Allow once"/);
  assert.equal(runtime.sessions.get(id).pendingUi.size, 0);
  assert.equal((await request(baseUrl, `/v1/sessions/${id}/ui`, { method: "POST", body: { id: "child-dialog", value: "Allow once" } })).response.status, 404);
});

test("child approval cancellation and task completion expire only matching dialogs", async (t) => {
  const { baseUrl, children, runtime } = await fixture(t, config({ limits: { maxPendingUi: 4 } }));
  const id = await createSession(baseUrl);
  const session = runtime.sessions.get(id);
  for (const [dialog, toolCallId, taskId] of [["a", "parent-a", "child-a"], ["b", "parent-a", "child-b"], ["c", "parent-b", "child-a"]]) {
    const owner = { version: 1, toolCallId, taskId, role: "scout", requestId: `request-${dialog}` };
    children[0].output({ type: "extension_ui_request", id: dialog, method: "select", title: `Pi child approval ${JSON.stringify(owner)}\nread: README.md`, options: ["Allow once", "Deny"], timeout: 60_000 });
  }
  children[0].output({ type: "extension_ui_request", id: "ordinary", method: "select", title: "Choose", options: ["Allow once", "Deny"] });
  children[0].output({ type: "tool_execution_update", toolCallId: "parent-a", partialResult: { details: { jobs: [{ taskId: "child-a", approvalClosed: "request-c" }] } } });
  assert.equal(session.pendingUi.size, 4, "a wrong request ID never cancels another child");
  children[0].output({ type: "tool_execution_update", toolCallId: "parent-a", partialResult: { details: { jobs: [{ taskId: "child-a", approvalClosed: "request-a" }] } } });
  assert.deepEqual([...session.pendingUi.keys()], ["b", "c", "ordinary"]);
  assert.equal((await request(baseUrl, `/v1/sessions/${id}/ui`, { method: "POST", body: { id: "a", value: "Allow once" } })).response.status, 404);
  children[0].output({ type: "tool_execution_end", toolCallId: "parent-a" });
  assert.deepEqual([...session.pendingUi.keys()], ["c", "ordinary"]);
  const expired = session.events.records.map((event) => JSON.parse(event.data)).filter((event) => event.event === "extension_ui_expired");
  assert.deepEqual(expired.map((event) => event.id), ["a", "b"]);
});

test("body, session, pending-command, and timeout limits are enforced", async (t) => {
  const cfg = config({
    limits: { maxSessions: 1, maxBodyBytes: 1024, maxPendingCommands: 1, commandTimeoutMs: 30 },
  });
  const { baseUrl } = await fixture(t, cfg);
  const oversized = await request(baseUrl, "/v1/sessions", {
    method: "POST",
    body: `{"profile":"default","padding":"${"x".repeat(1100)}"}`,
  });
  assert.equal(oversized.response.status, 413);
  const id = await createSession(baseUrl);
  const second = await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } });
  assert.equal(second.response.status, 429);

  const firstPromise = request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { id: "wait", type: "get_state" } });
  await new Promise((resolve) => setImmediate(resolve));
  const pending = await request(baseUrl, `/v1/sessions/${id}/rpc`, { method: "POST", body: { id: "other", type: "get_state" } });
  assert.equal(pending.response.status, 429);
  const timedOut = await firstPromise;
  assert.equal(timedOut.response.status, 504);
});

test("exited sessions do not consume the active session quota", async (t) => {
  const cfg = config({ limits: { maxSessions: 1 } });
  const { baseUrl, children, spawns } = await fixture(t, cfg);
  await createSession(baseUrl);
  children[0].exited = true;
  children[0].emit("exit", 0, null);
  await createSession(baseUrl);
  assert.equal(spawns.length, 2);
});

test("termination signals the detached child process group when available", async (t) => {
  const groupSignals = [];
  let child;
  const { baseUrl, children } = await fixture(t, config(), {
    signalProcessGroup(pid, signal) {
      groupSignals.push({ pid, signal });
      child.kill(signal);
    },
  });
  const id = await createSession(baseUrl);
  child = children[0];
  child.pid = 4242;
  await request(baseUrl, `/v1/sessions/${id}`, { method: "DELETE" });
  assert.deepEqual(groupSignals, [{ pid: 4242, signal: "SIGTERM" }]);
});

test("runtime supervisor bounds logs and stops a crash loop", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-rpc-supervisor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtimePath = join(directory, "runtime.sh");
  const countPath = join(directory, "count");
  const logPath = join(directory, "runtime.log");
  const bash = process.env.TEST_BASH ?? "/bin/bash";
  await writeFile(runtimePath, `#!${bash}\nprintf x >> ${JSON.stringify(countPath)}\nprintf '%s\\n' '${"x".repeat(2048)}'\nexit 7\n`);
  await chmod(runtimePath, 0o755);
  const result = spawnSync(bash, [new URL("../supervise.sh", import.meta.url).pathname], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      PI_RPC_RUNTIME_EXECUTABLE: runtimePath,
      PI_RPC_LOG_FILE: logPath,
      PI_RPC_MAX_LOG_BYTES: "1024",
      PI_RPC_MAX_CRASHES: "3",
      PI_RPC_STABLE_SECONDS: "60",
      PI_RPC_INITIAL_BACKOFF_SECONDS: "0",
      PI_RPC_MAX_BACKOFF_SECONDS: "0",
    },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(await readFile(countPath, "utf8"), "xxx");
  assert.ok((await stat(logPath)).size <= 1024);
  assert.match(await readFile(logPath, "utf8"), /giving up$/m);
});

test("fast-mode metadata is unknown until valid extension status and rejects malformed state", async (t) => {
  const { runtime, baseUrl, children } = await fixture(t);
  const id = await createSession(baseUrl);
  const session = runtime.sessions.get(id);
  assert.equal(session.metadata().fastMode, null);
  for (const value of [{ available: true, enabled: false }, { available: true, enabled: true }, { available: false, enabled: false }]) {
    children[0].output({ type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-fast", statusText: JSON.stringify(value) });
    assert.deepEqual(session.metadata().fastMode, value);
    assert.deepEqual((await request(baseUrl, `/v1/sessions/${id}`)).body.session.fastMode, value);
  }
  for (const statusText of ['{"available":false,"enabled":true}', '{"available":true,"enabled":"true"}', '{}', 'bad json']) {
    children[0].output({ type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-fast", statusText });
    assert.equal(session.metadata().fastMode, null);
  }
});

test("idle cleanup preserves disconnected quiet work and pending dialogs", async (t) => {
  for (const record of [
    { type: "agent_start" }, // Includes silent tool execution such as a long sleep.
    { type: "auto_retry_start" },
    { type: "auto_compaction_start" },
    { type: "compaction_start" },
    { type: "extension_ui_request", id: "approval", method: "confirm", title: "Allow?" },
    { type: "extension_ui_request", id: "reply", method: "input", title: "Reply?" },
  ]) {
    await t.test(`${record.type}/${record.method ?? "work"}`, async (t) => {
      let currentTime = 1_000;
      const { runtime, baseUrl, children } = await fixture(t, config({
        limits: { idleTimeoutMs: 100, cleanupIntervalMs: 50, shutdownGraceMs: 10, killGraceMs: 10 },
      }), { now: () => currentTime });
      const created = await createSession(baseUrl);
      const session = runtime.sessions.get(created);
      children[0].output(record);
      assert.equal(session.clients.size, 0);
      assert.equal(session.pending.size, 0);
      currentTime = 2_000;
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(session.status, "running");
      assert.equal(runtime.sessions.size, 1);
      assert.equal(children[0].input.includes('"type":"abort"'), false);

      // Explicit runtime shutdown must still terminate protected work.
      await runtime.close();
      assert.equal(children[0].exited, true);
    });
  }
});

test("settled quiet work becomes eligible for idle cleanup again", async (t) => {
  let currentTime = 1_000;
  const diagnosticEvents = [];
  const { runtime, baseUrl, children } = await fixture(t, config({
    limits: { idleTimeoutMs: 100, cleanupIntervalMs: 50, shutdownGraceMs: 10, killGraceMs: 10 },
  }), { now: () => currentTime, diagnostics: { record(event, fields) { diagnosticEvents.push({ event, ...fields }); } } });
  await createSession(baseUrl);
  children[0].output({ type: "agent_start" });
  currentTime = 2_000;
  children[0].output({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(runtime.sessions.size, 1, "settling starts a fresh idle window");
  currentTime = 3_000;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(runtime.sessions.size, 0);
  assert.equal(diagnosticEvents.find((row) => row.event === "stop_requested").reason, "idle_cleanup");
});

test("idle cleanup and graceful close terminate every child", async (t) => {
  let currentTime = 1_000;
  const cfg = config({
    limits: { idleTimeoutMs: 100, cleanupIntervalMs: 50, shutdownGraceMs: 10, killGraceMs: 10 },
  });
  const { runtime, baseUrl, children } = await fixture(t, cfg, { now: () => currentTime });
  await createSession(baseUrl);
  currentTime = 2_000;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(runtime.sessions.size, 0);
  assert.match(children[0].input, /{"type":"abort"}\n/);

  await createSession(baseUrl);
  await runtime.close();
  assert.equal(runtime.sessions.size, 0);
  assert.equal(children.every((child) => child.exited), true);
});

test("LF parser handles a fragmented snapshot at the byte limit without rebuilding every prefix", (t) => {
  const stream = new PassThrough();
  const records = [];
  const snapshot = { text: "λ".repeat(32 * 1024) };
  const bytes = Buffer.from(JSON.stringify(snapshot));
  // Count bytes, not wall time. Concatenating the accumulated prefix on
  // every read used to copy over 2 GiB for a 16 MiB snapshot.
  const concat = Buffer.concat;
  let concatenated = 0;
  t.mock.method(Buffer, "concat", (...args) => {
    const result = concat(...args);
    concatenated += result.length;
    return result;
  });
  internals.attachLfJsonReader(stream, bytes.length, value => records.push(value), assert.fail);
  for (let i = 0; i < bytes.length; i += 257) stream.write(bytes.subarray(i, i + 257));
  stream.end('\n{}\r\n{"end":true}\n');
  assert.deepEqual(records, [snapshot, {}, { end: true }]);
  assert.ok(concatenated <= 2 * bytes.length);
});

test("LF parser bounds oversized prefixes and discards only until the next LF", () => {
  const stream = new PassThrough();
  const prefixes = [], records = [];
  internals.attachLfJsonReader(stream, 8, value => records.push(value), assert.fail, prefix => {
    prefixes.push(prefix.toString());
    return true;
  });
  stream.write("1234");
  stream.write("56789");
  stream.write("discard");
  stream.write("ed\n{}\nabc");
  stream.end("defghijk\n{}\n");
  assert.deepEqual(prefixes, ["12345678", "abcdefgh"]);
  assert.deepEqual(records, [{}, {}]);
});

test("LF parser rejects overlong unterminated records", async () => {
  const stream = new PassThrough();
  const errors = [];
  internals.attachLfJsonReader(stream, 8, () => assert.fail("record should not parse"), (error) => errors.push(error));
  stream.write("123456789");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /unterminated record/);
});

test("uploads enforce auth, identity, profile, bounds and generated private paths", async (t) => {
  const { baseUrl, runtime } = await fixture(t);
  const session = (await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  const endpoint = `/v1/sessions/${session.id}/uploads`;
  const options = { method: "POST", headers: { "X-Pi-Session-Id": session.nativeSessionId }, body: { profile: "default", data: "AP9BQgo=" } };
  assert.equal((await request(baseUrl, endpoint, { ...options, auth: false })).response.status, 401);
  assert.equal((await request(baseUrl, endpoint, { ...options, headers: {} })).response.status, 400);
  assert.equal((await request(baseUrl, endpoint, { ...options, headers: { "X-Pi-Session-Id": RESUME_ID } })).response.status, 409);
  for (const body of [{ ...options.body, profile: "other" }, { ...options.body, path: "../../escape" }, { ...options.body, name: "../../escape" }, { ...options.body, data: "!!!" }, { ...options.body, data: "AB==" }]) {
    assert.equal((await request(baseUrl, endpoint, { ...options, body })).response.status, 400);
  }
  assert.equal((await request(baseUrl, endpoint, { ...options, body: { ...options.body, data: "A".repeat(2048) } })).response.status, 413);
  const result = await request(baseUrl, endpoint, options);
  assert.equal(result.response.status, 201);
  const directory = join(result.body.path, "..");
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.match(result.body.path, /\/pi-upload-[^/]+\/file$/);
  assert.deepEqual(await readFile(result.body.path), Buffer.from(options.body.data, "base64"));
  assert.equal((await stat(result.body.path)).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const owned = runtime.sessions.get(session.id);
  owned.uploadCount = 100;
  assert.equal((await request(baseUrl, endpoint, options)).body.error.code, "upload_quota");
  owned.uploadCount = 0; owned.conversationLocked = true;
  assert.equal((await request(baseUrl, endpoint, options)).response.status, 409);
  owned.conversationLocked = false;
  owned.profile.allowedCommands.delete("prompt");
  assert.equal((await request(baseUrl, endpoint, options)).response.status, 403);
  assert.equal((await fetch(`${baseUrl}/attachments.mjs`)).status, 200);
});

async function sandboxFilesFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-sandbox-files-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, "project"), sessionDir = join(root, "history");
  await mkdir(cwd);
  const settings = config({ profiles: { default: { cwd, sessionDir } }, sandbox: { enable: true, executable: "/bin/bwrap" } });
  return { root, cwd, sessionDir, ...await fixture(t, settings, { realpath: sandboxRealpath }) };
}

test("sandbox /mnt/data is a private writable output mount with exact, conversation-bound downloads", { skip: process.platform !== "linux" }, async (t) => {
  const { root, cwd, sessionDir, baseUrl, spawns, children } = await sandboxFilesFixture(t);
  const id = await createSession(baseUrl), other = await createSession(baseUrl);
  const output = ({ args }) => {
    const i = args.indexOf("/mnt/data");
    assert.equal(args[i - 2], "--bind");
    return args[i - 1];
  };
  const mount = output(spawns[0]);
  assert.equal(join(mount, ".."), root);
  assert.equal((await stat(mount)).mode & 0o777, 0o700);
  assert.notEqual(mount, output(spawns[1]));
  assert.ok(!spawns[1].args.includes(mount));
  const download = (session, path, nativeId = session) => request(baseUrl, `/v1/sessions/${session}/downloads`, {
    method: "POST", headers: { "X-Pi-Session-Id": nativeId }, body: { path },
  });
  const path = "/mnt/data/email-outbox.png";
  await writeFile(join(mount, "email-outbox.png"), "picture");
  const result = await download(id, path);
  assert.equal(result.response.status, 200);
  assert.equal(result.body.filename, "email-outbox.png");
  assert.equal(Buffer.from(result.body.data, "base64").toString(), "picture");
  assert.equal((await download(other, path)).response.status, 404);
  assert.equal((await download(id, path, other)).response.status, 409);
  await symlink(cwd, join(mount, "alias"));
  for (const forbidden of ["/mnt/data/../project/file", "/mnt/data/alias/file", "/mnt/data-other/file", join(mount, "email-outbox.png")]) {
    assert.equal((await download(id, forbidden)).response.status, 403, forbidden);
  }
  await mkdir(join(mount, "repo/.git"), { recursive: true });
  await writeFile(join(mount, "repo/result"), "nested");
  assert.equal((await download(id, "/mnt/data/result")).response.status, 404);
  assert.equal((await download(id, "/mnt/data/repo/result")).response.status, 200);
  children[0].output({ type: "response", command: "get_state", success: true, data: { sessionId: RESUME_ID } });
  assert.equal((await download(id, path, RESUME_ID)).response.status, 409);
  children[0].kill("SIGTERM");
  await writeFile(join(sessionDir, `${id}.jsonl`), JSON.stringify({ type: "session", id, cwd }) + "\n");
  const resumed = await createSession(baseUrl, { profile: "default", resume: id });
  assert.equal(output(spawns[2]), mount);
  assert.equal((await download(resumed, path, id)).response.status, 200);
  await rename(mount, `${mount}-old`);
  await mkdir(mount, { mode: 0o700 });
  assert.equal((await download(resumed, path, id)).response.status, 503);
});

test("sandbox uploads land in a private read-only mount reused only on resume", { skip: process.platform !== "linux" }, async (t) => {
  const { root, cwd, sessionDir, baseUrl, spawns, children } = await sandboxFilesFixture(t);
  const id = await createSession(baseUrl);
  await createSession(baseUrl);
  const upload = (nativeId = id) => request(baseUrl, `/v1/sessions/${id}/uploads`, {
    method: "POST", headers: { "X-Pi-Session-Id": nativeId }, body: { profile: "default", data: "AP9BQgo=" },
  });
  const result = await upload();
  assert.equal(result.response.status, 201);
  const { path } = result.body;
  const mount = join(path, "../..");
  assert.equal(join(mount, ".."), root);
  assert.equal((await stat(mount)).mode & 0o777, 0o700);
  assert.deepEqual(await readFile(path), Buffer.from("AP9BQgo=", "base64"));
  const hasMount = ({ args }) => args.some((arg, i) => arg === "--ro-bind" && args[i + 1] === mount && args[i + 2] === mount);
  assert.ok(hasMount(spawns[0]));
  assert.ok(!spawns[1].args.includes(mount));
  assert.ok(!spawns[0].args.includes(root), "never bind the supervisor's temp directory");
  assert.equal(join((await upload()).body.path, "../.."), mount);

  // A recreated host directory isn't the one bound into an already running child.
  const moved = `${mount}-moved`;
  await rename(mount, moved);
  await mkdir(mount, { mode: 0o700 });
  assert.equal((await upload()).response.status, 503);
  await rm(mount, { recursive: true });
  await rename(moved, mount);
  // Even with a matching header, child-reported state cannot retarget a mount.
  children[0].output({ type: "response", command: "get_state", success: true, data: { sessionId: RESUME_ID } });
  assert.equal((await upload(RESUME_ID)).response.status, 409);
  children[0].kill("SIGTERM");
  await writeFile(join(sessionDir, `${id}.jsonl`), JSON.stringify({ type: "session", id, cwd }) + "\n");
  await createSession(baseUrl, { profile: "default", resume: id });
  assert.ok(hasMount(spawns[2]));

  children[2].kill("SIGTERM");
  await rename(mount, moved);
  await symlink(moved, mount);
  const rejected = await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: id } });
  assert.equal(rejected.body.error.code, "spawn_failed");
  assert.equal(spawns.length, 3);
});

test("uploads reject read-only credentials", async (t) => {
  const readToken = "read-only-upload-token";
  const { baseUrl } = await fixture(t, config({ auth: { tokens: [
    { sha256: TOKEN_HASH, scopes: ALL_SCOPES },
    { sha256: createHash("sha256").update(readToken).digest("hex"), scopes: ["sessions:read"] },
  ] } }));
  const session = (await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  assert.equal((await request(baseUrl, `/v1/sessions/${session.id}/uploads`, { method: "POST", token: readToken,
    headers: { "X-Pi-Session-Id": session.nativeSessionId }, body: { profile: "default", data: "" } })).response.status, 403);
});

test("uploads enforce decoded size and separate session storage", async (t) => {
  const { baseUrl } = await fixture(t, config({ limits: { maxBodyBytes: 8 * 1024 * 1024 } }));
  const create = async () => (await request(baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).body.session;
  const a = await create(), b = await create();
  const upload = (session, data, native = session.nativeSessionId) => request(baseUrl, `/v1/sessions/${session.id}/uploads`, {
    method: "POST", headers: { "X-Pi-Session-Id": native }, body: { profile: "default", data },
  });
  assert.equal((await upload(b, "AA==", a.nativeSessionId)).response.status, 409);
  const oversized = await upload(a, Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"));
  assert.equal(oversized.body.error.code, "upload_too_large");
  const first = await upload(a, "AA=="), second = await upload(b, "AA==");
  for (const result of [first, second]) {
    assert.equal(result.response.status, 201);
    t.after(() => rm(join(result.body.path, ".."), { recursive: true, force: true }));
  }
  assert.notEqual(first.body.path, second.body.path);
});

test("session folder API validates scopes, labels, storage and native profile ownership", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-folders-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["default", "alias", "other"]) await mkdir(join(root, name));
  const source = join(root, "default", `${RESUME_ID}.jsonl`);
  const original = JSON.stringify({ type: "session", id: RESUME_ID, cwd: "/workspace" }) + "\n";
  await writeFile(source, original);
  const settings = config({ profiles: {
    default: { cwd: "/workspace", sessionDir: join(root, "default") },
    alias: { cwd: "/workspace", sessionDir: join(root, "alias") },
    other: { cwd: "/other", sessionDir: join(root, "other") },
    ephemeral: { cwd: "/workspace" },
    missing: { cwd: "/workspace", sessionDir: join(root, "missing") },
  } });
  const first = await fixture(t, settings);
  const path = "/v1/session-folders?profile=default";
  const put = (body, options = {}) => request(first.baseUrl, path, { method: "PUT", body, ...options });
  for (const method of ["GET", "PUT"]) {
    assert.equal((await request(first.baseUrl, path, { method, auth: false })).response.status, 401);
  }
  for (const folder of [null, 5, ".", "a/../b", "x".repeat(81), Array(13).fill("x").join("/")]) {
    assert.equal((await put({ id: RESUME_ID, folder })).response.status, 400);
  }
  for (const id of ["../../outside", "", null]) assert.equal((await put({ id, folder: "x" })).response.status, 400);
  assert.equal((await put({ id: "00000000-0000-4000-8000-000000000000", folder: "x" })).response.status, 404);
  for (const profile of ["", "unconfigured"]) {
    assert.equal((await request(first.baseUrl, `/v1/session-folders?profile=${profile}`)).response.status, 400);
  }
  for (const profile of ["ephemeral", "missing"]) {
    for (const method of ["GET", "PUT"]) {
      const result = await request(first.baseUrl, `/v1/session-folders?profile=${profile}`, { method, body: method === "PUT" ? { id: RESUME_ID, folder: "x" } : undefined });
      assert.equal(result.response.status, 409);
      assert.equal(result.body.error.code, "session_folders_unavailable");
    }
  }
  assert.equal((await request(first.baseUrl, "/v1/session-folders?profile=other", { method: "PUT", body: { id: RESUME_ID, folder: "x" } })).response.status, 404);
  for (const importOnly of [null, 0, "true", {}, []]) {
    assert.equal((await put({ id: RESUME_ID, folder: "x", importOnly })).response.status, 400);
  }
  assert.deepEqual((await put({ id: RESUME_ID, folder: "Legacy", importOnly: true })).body, { id: RESUME_ID, folder: "Legacy" });
  assert.deepEqual((await put({ id: RESUME_ID, folder: " / Work // Project / " })).body, { id: RESUME_ID, folder: "Work/Project" });
  assert.deepEqual((await put({ id: RESUME_ID, folder: "Stale", importOnly: true })).body, { id: RESUME_ID, folder: "Work/Project" });
  await first.runtime.close();
  const second = await fixture(t, settings);
  assert.deepEqual((await request(second.baseUrl, path)).body, { folders: [{ id: RESUME_ID, folder: "Work/Project" }] });
  for (const profile of ["alias", "other"]) {
    assert.deepEqual((await request(second.baseUrl, `/v1/session-folders?profile=${profile}`)).body, { folders: [] });
  }
  assert.equal((await request(second.baseUrl, path, { method: "PUT", body: { id: RESUME_ID, folder: " / / " } })).response.status, 200);
  assert.deepEqual((await request(second.baseUrl, path)).body, { folders: [{ id: RESUME_ID, folder: "" }] });
  await second.runtime.close();
  const third = await fixture(t, settings);
  assert.deepEqual((await request(third.baseUrl, path)).body, { folders: [{ id: RESUME_ID, folder: "" }] });
  assert.deepEqual((await request(third.baseUrl, path, { method: "PUT", body: { id: RESUME_ID, folder: "Stale", importOnly: true } })).body, { id: RESUME_ID, folder: "" });
  assert.deepEqual((await request(third.baseUrl, path)).body, { folders: [{ id: RESUME_ID, folder: "" }] });
  assert.equal(await readFile(source, "utf8"), original);
  for (const scope of ["sessions:read", "sessions:write", "profiles:read"]) {
    const scoped = await fixture(t, config({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: [scope] }] }, profiles: { default: { cwd: "/workspace", sessionDir: join(root, "default") } } }));
    assert.equal((await request(scoped.baseUrl, path)).response.status, scope === "sessions:read" ? 200 : 403);
    assert.equal((await request(scoped.baseUrl, path, { method: "PUT", body: { id: RESUME_ID, folder: "x" } })).response.status, scope === "sessions:write" ? 200 : 403);
  }
});

test("folder sessions start concurrently in selected cwd and resume there after restart", async (t) => {
  const { realpath } = await import("node:fs/promises");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-folder-rpc-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), sessionDir = join(root, "history");
  await mkdir(cwd); await mkdir(sessionDir);
  const settings = config({ profiles: { default: { cwd: root, sessionDir, env: { PROJECT_VALUE: "yes" } } } });
  const first = await fixture(t, settings);
  const folders = await request(first.baseUrl, `/v1/folders?path=${encodeURIComponent(root)}`);
  assert.equal(folders.response.status, 200);
  assert.ok(folders.body.directories.some((entry) => entry.path === cwd));
  const created = await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { cwd, name: "Project" } });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.session.cwd, cwd);
  assert.equal(first.spawns[0].options.cwd, cwd);
  assert.equal(first.spawns[0].options.env.PROJECT_VALUE, "yes");
  await createSession(first.baseUrl, { cwd });
  assert.equal(first.spawns.length, 2);
  assert.notEqual(first.spawns[0].args.join(" "), first.spawns[1].args.join(" "));
  const id = created.body.session.nativeSessionId;
  await writeFile(join(sessionDir, `${id}.jsonl`), JSON.stringify({ type: "session", version: 3, id, cwd }) + "\n");
  await first.runtime.close();
  const second = await fixture(t, settings);
  const history = await request(second.baseUrl, "/v1/history?profile=default");
  assert.equal(history.body.sessions[0].cwd, cwd);
  const resumed = await request(second.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", resume: id } });
  assert.equal(resumed.response.status, 201);
  assert.equal(second.spawns[0].options.cwd, cwd);
  for (const body of [{ cwd: `${root}-outside` }, { cwd: root, resume: id }, { cwd: 42 }]) {
    assert.equal((await request(second.baseUrl, "/v1/sessions", { method: "POST", body })).response.status, 400);
  }
  assert.equal((await request(second.baseUrl, "/v1/folders", { auth: false })).response.status, 401);
  assert.equal((await request(second.baseUrl, "/v1/folders", { token: "bad" })).response.status, 401);
});

test("session folder creation validates labels and scopes before starting Pi", async (t) => {
  const first = await fixture(t);
  for (const folder of [null, 42, "..", "Work/../Project", "x".repeat(81)]) {
    const result = await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", folder } });
    assert.equal(result.response.status, 400);
    assert.equal(result.body.error.code, "invalid_session_folder");
  }
  assert.equal((await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", folder: "Work", resume: RESUME_ID } })).response.status, 400);
  assert.equal(first.spawns.length, 0);
  const scoped = await fixture(t, config({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["sessions:create"] }] } }));
  assert.equal((await request(scoped.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default", folder: "Work" } })).response.status, 403);
  assert.equal(scoped.spawns.length, 0);
  assert.equal((await request(scoped.baseUrl, "/v1/sessions", { method: "POST", body: { profile: "default" } })).response.status, 201);
});

test("session folder creation persists grouping before a prompt without changing cwd", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-new-session-group-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = config({ profiles: { default: { cwd: "/workspace", sessionDir: root } } });
  const first = await fixture(t, settings);
  const result = await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { folder: " / brian // Work / ", name: "Grouped session" } });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.session.folder, "brian/Work");
  assert.equal(first.spawns[0].options.cwd, "/workspace");
  const id = result.body.session.nativeSessionId;
  assert.deepEqual((await request(first.baseUrl, "/v1/session-folders?profile=default")).body.folders, [{ id, folder: "brian/Work" }]);
  assert.equal((await request(first.baseUrl, "/v1/session-folders?profile=default", { method: "PUT", body: { id, folder: "brian/Other" } })).response.status, 200);
  assert.deepEqual((await request(first.baseUrl, "/v1/session-folders?profile=default")).body.folders, [{ id, folder: "brian/Other" }]);
  await writeFile(join(root, `${id}.jsonl`), JSON.stringify({ type: "session", version: 3, id, cwd: "/workspace" }) + "\n");
  await first.runtime.close();
  const second = await fixture(t, settings);
  assert.deepEqual((await request(second.baseUrl, "/v1/session-folders?profile=default")).body.folders, [{ id, folder: "brian/Other" }]);
  const ephemeral = await fixture(t, config({ profiles: { default: { cwd: "/workspace" } } }));
  assert.equal((await request(ephemeral.baseUrl, "/v1/sessions", { method: "POST", body: { folder: "brian" } })).response.status, 409);
  assert.equal(ephemeral.spawns.length, 0);
});

test("session folder DELETE ungroups nested labels and live sessions", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-delete-folder-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = config({ profiles: { default: { cwd: "/workspace", sessionDir: root } } });
  const first = await fixture(t, settings);
  const path = "/v1/session-folders?profile=default";
  const del = (body, options = {}) => request(first.baseUrl, path, { method: "DELETE", body, ...options });
  assert.equal((await del({ folder: "Work" }, { auth: false })).response.status, 401);
  for (const body of [null, {}, { folder: "" }, { folder: "Work", extra: true }, { folder: 5 }, { folder: "a/../b" }]) {
    assert.equal((await del(body)).response.status, 400);
  }
  assert.deepEqual((await del({ folder: "Missing" })).body, { folder: "Missing", ungrouped: [] });
  const nested = await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { folder: "Work/Agentbox", name: "Nested" } });
  const sibling = await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { folder: "Work/Other", name: "Sibling" } });
  const personal = await request(first.baseUrl, "/v1/sessions", { method: "POST", body: { folder: "Personal", name: "Personal" } });
  assert.equal(nested.response.status, 201);
  assert.equal(sibling.response.status, 201);
  assert.equal(personal.response.status, 201);
  const nestedId = nested.body.session.nativeSessionId;
  const siblingId = sibling.body.session.nativeSessionId;
  const personalId = personal.body.session.nativeSessionId;
  await writeFile(join(root, `${nestedId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: nestedId, cwd: "/workspace" }) + "\n");
  await writeFile(join(root, `${siblingId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: siblingId, cwd: "/workspace" }) + "\n");
  await writeFile(join(root, `${personalId}.jsonl`), JSON.stringify({ type: "session", version: 3, id: personalId, cwd: "/workspace" }) + "\n");
  const deleted = await del({ folder: " / Work / " });
  assert.equal(deleted.response.status, 200);
  assert.equal(deleted.body.folder, "Work");
  assert.deepEqual(new Set(deleted.body.ungrouped.map((item) => item.id)), new Set([nestedId, siblingId]));
  assert.ok(deleted.body.ungrouped.every((item) => item.folder === ""));
  const listed = await request(first.baseUrl, path);
  assert.deepEqual(new Map(listed.body.folders.map(({ id, folder }) => [id, folder])), new Map([
    [nestedId, ""],
    [siblingId, ""],
    [personalId, "Personal"],
  ]));
  assert.equal((await request(first.baseUrl, "/v1/sessions")).body.sessions.find((session) => session.nativeSessionId === nestedId).folder, "");
  assert.equal((await request(first.baseUrl, "/v1/sessions")).body.sessions.find((session) => session.nativeSessionId === personalId).folder, "Personal");
  for (const scope of ["sessions:read", "sessions:write", "profiles:read"]) {
    const scoped = await fixture(t, config({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: [scope] }] }, profiles: { default: { cwd: "/workspace", sessionDir: root } } }));
    assert.equal((await request(scoped.baseUrl, path, { method: "DELETE", body: { folder: "Personal" } })).response.status, scope === "sessions:write" ? 200 : 403);
  }
});

const HISTORY_ID = "01991817-3dac-7000-8123-0123456789ab";
const historyUrl = (action, id = RESUME_ID) => `/v1/history/${id}/${action}?profile=default`;
const syncUrl = cursor => `/v1/sync?profile=default${cursor ? `&cursor=${cursor}` : ""}`;
const messageLine = (id, parentId, content = id) => JSON.stringify({ type: "message", id, parentId, message: { role: "user", content } }) + "\n";
async function savedFixture(t, overrides = {}, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-sync-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, "sessions"), historyIndexDir = join(root, "index");
  await mkdir(sessions);
  const file = (id = RESUME_ID) => join(sessions, `${id}.jsonl`);
  const marker = (id = RESUME_ID) => join(sessions, `.archived-${id}`);
  const lines = (id = RESUME_ID) => JSON.stringify({ type: "session", version: 3, cwd: root, id }) + "\n" + messageLine("a", null, "First");
  await writeFile(file(), lines());
  const cfg = config({ profiles: { default: { cwd: root, sessionDir: sessions } }, allowedCommands: ["get_state", "get_entries"], ...overrides });
  const start = () => fixture(t, cfg, { historyIndexDir, ...options });
  return { ...await start(), start, file, marker, lines };
}

test("history sync persists profile deltas, explicit opens and tombstones across restart", async t => {
  let now = Date.now();
  const { baseUrl, runtime, start, file, marker, lines, spawns } = await savedFixture(t, {}, { now: () => now });
  const sync = async cursor => (await request(baseUrl, syncUrl(cursor))).body;
  const initial = await sync();
  assert.equal(initial.reset, true);
  assert.equal(initial.sessions[0].name, "First");
  assert.equal(initial.sessions[0].lastOpenedAt, null);
  assert.deepEqual(await sync(initial.cursor), { profile: "default", reset: false, sessions: [], deleted: [], cursor: initial.cursor });
  await writeFile(file(HISTORY_ID), lines(HISTORY_ID));
  const added = await sync(initial.cursor);
  assert.deepEqual(added.sessions.map(s => s.id), [HISTORY_ID]);
  await writeFile(marker(), "");
  const archived = await sync(added.cursor);
  assert.equal(archived.sessions[0].archived, true);
  assert.ok(archived.sessions[0].archivedAt);
  assert.equal(archived.sessions[0].lastOpenedAt, null);
  assert.equal((await request(baseUrl, historyUrl("open"), { method: "POST" })).response.status, 200);
  const opened = new Date(now).toISOString();
  now += 60_000;
  const delta = await sync(archived.cursor);
  assert.equal(delta.sessions[0].lastOpenedAt, opened);
  assert.equal(spawns.length, 0);
  await runtime.close();
  const restarted = await start();
  const next = async cursor => (await request(restarted.baseUrl, syncUrl(cursor))).body;
  assert.deepEqual((await next(delta.cursor)).sessions, []);
  await rm(file(HISTORY_ID));
  const deleted = await next(delta.cursor);
  assert.deepEqual(deleted.deleted, [HISTORY_ID]);
  assert.deepEqual((await next(deleted.cursor)).deleted, []);
  const reset = await next("unknown");
  assert.equal(reset.reset, true);
  assert.equal(reset.sessions[0].lastOpenedAt, opened);
  assert.deepEqual(reset.deleted, []);
  await writeFile(file(), "broken");
  assert.equal((await request(restarted.baseUrl, syncUrl(deleted.cursor))).response.status, 503);
});

test("history pages use persisted branch boundaries, tolerate incomplete appends and reject changed prefixes", async t => {
  const { baseUrl, file, lines, spawns } = await savedFixture(t);
  const get = async query => request(baseUrl, `${historyUrl("messages")}&${query}`);
  const data = lines() + messageLine("other", "a") + messageLine("b", "a", "你好") + messageLine("c", "b");
  await writeFile(file(), data);
  const page = (await get("limit=2")).body;
  assert.deepEqual(page.messages.map(m => m.entryId), ["b", "c"]);
  assert.equal(page.messages[0].message.content, "你好");
  assert.equal(page.hasOlder, true);
  assert.equal(page.hasNewer, false);
  const older = (await get(`before=${page.before}`)).body;
  assert.deepEqual(older.messages.map(m => m.entryId), ["a"]);
  assert.equal(older.hasOlder, false);
  assert.equal(older.after, page.before);
  await appendFile(file(), messageLine("d", "c") + messageLine("e", "d") + '{"type":');
  const newer = (await get(`after=${page.after}&limit=1`)).body;
  assert.deepEqual(newer.messages.map(m => m.entryId), ["d"]);
  assert.equal(newer.hasNewer, true);
  const last = (await get(`after=${newer.after}`)).body;
  assert.deepEqual(last.messages.map(m => m.entryId), ["e"]);
  assert.deepEqual((await get(`after=${last.after}`)).body.messages, []);
  await writeFile(file(), data.replace("First", "Changed"));
  assert.equal((await get(`after=${page.after}`)).body.error.code, "history_reset");
  for (const query of ["limit=0", "limit=101", "after=invalid", `after=${page.after}&before=${page.before}`]) {
    assert.equal((await get(query)).response.status, 400);
  }
  await writeFile(file(), data + messageLine("huge", "c", "x".repeat(2000)));
  assert.equal((await get("")).response.status, 413);
  assert.equal(spawns.length, 0);
});

test("history sync and purge enforce read, command, write and distinct purge permissions", async t => {
  const { baseUrl, marker, file } = await savedFixture(t, { allowedCommands: ["get_state"] });
  await writeFile(marker(), "");
  assert.equal((await request(baseUrl, syncUrl(), { auth: false })).response.status, 401);
  assert.equal((await request(baseUrl, historyUrl("messages"))).response.status, 403);
  assert.equal((await request(baseUrl, historyUrl("permanent"), { method: "DELETE", headers: { "X-Pi-Session-Id": RESUME_ID } })).response.status, 403);
  assert.ok(await stat(file()));
  const read = await savedFixture(t, { auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["sessions:read"] }] } });
  for (const action of ["pin", "open"]) assert.equal((await request(read.baseUrl, historyUrl(action), { method: "POST" })).response.status, 403);
});

test("permanent deletion requires an inactive, unpinned, uniquely archived regular file and confirms native identity", { skip: process.platform !== "linux" }, async t => {
  const { baseUrl, file, marker, lines, spawns } = await savedFixture(t, { auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["*"] }] } });
  const purge = (id = RESUME_ID) => request(baseUrl, historyUrl("permanent"), { method: "DELETE", headers: { "X-Pi-Session-Id": id } });
  const pin = pinned => request(baseUrl, historyUrl("pin"), { method: "POST", body: { pinned } });
  assert.equal((await purge(HISTORY_ID)).response.status, 400);
  assert.equal((await purge()).response.status, 409);
  await symlink(file(), marker());
  assert.equal((await purge()).response.status, 409);
  await rm(marker());
  await writeFile(marker(), "");
  await link(file(), file(HISTORY_ID));
  assert.equal((await purge()).response.status, 409);
  await rm(file(HISTORY_ID));
  const duplicate = file().replace(RESUME_ID, `copy_${RESUME_ID}`);
  await writeFile(duplicate, lines());
  assert.equal((await purge()).response.status, 404);
  await rm(duplicate);
  assert.equal((await pin(true)).body.pinned, true);
  assert.equal((await purge()).body.error.code, "session_pinned");
  await pin(false);
  const cursor = (await request(baseUrl, syncUrl())).body.cursor;
  assert.equal((await purge()).response.status, 204);
  await assert.rejects(stat(file()), { code: "ENOENT" });
  await assert.rejects(stat(marker()), { code: "ENOENT" });
  assert.deepEqual((await request(baseUrl, syncUrl(cursor))).body.deleted, [RESUME_ID]);
  assert.equal(spawns.length, 0);
});

test("history retention is opt-in, archives before purge, respects opens, pins and supervised sessions", { skip: process.platform !== "linux" }, async t => {
  const day = 86_400_000;
  let now = Date.now();
  const disabled = await savedFixture(t, {}, { now: () => now + 200 * day });
  await disabled.runtime.runRetention();
  await assert.rejects(stat(disabled.marker()), { code: "ENOENT" });
  const retention = { enable: true, archiveAfterDays: 30, deleteArchivedAfterDays: 60 };
  const { baseUrl, runtime, file, marker, lines } = await savedFixture(t, { retention, auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["*"] }] } }, { now: () => now });
  const old = new Date(now - 100 * day);
  await utimes(file(), old, old);
  await runtime.runRetention();
  assert.ok(await stat(marker()));
  await runtime.runRetention();
  assert.ok(await stat(file()));
  await utimes(marker(), old, old);
  await request(baseUrl, historyUrl("open"), { method: "POST" });
  await runtime.runRetention();
  assert.ok(await stat(file()));
  await request(baseUrl, historyUrl("pin"), { method: "POST", body: { pinned: true } });
  now += 70 * day;
  await runtime.runRetention();
  assert.ok(await stat(file()));
  await request(baseUrl, historyUrl("pin"), { method: "POST", body: { pinned: false } });
  await writeFile(file(HISTORY_ID), lines(HISTORY_ID));
  await writeFile(marker(HISTORY_ID), "");
  await createSession(baseUrl, { profile: "default", resume: HISTORY_ID });
  now += 70 * day;
  await runtime.runRetention();
  await assert.rejects(stat(file()), { code: "ENOENT" });
  assert.ok(await stat(file(HISTORY_ID)));
  const active = await request(baseUrl, historyUrl("permanent", HISTORY_ID), { method: "DELETE", headers: { "X-Pi-Session-Id": HISTORY_ID } });
  assert.equal(active.body.error.code, "session_active");
  assert.equal(normalizeConfig(config({ retention: { enable: true } }), {}).retention.deleteArchivedAfterDays, 0);
  for (const invalid of [{ enable: "true" }, { archiveAfterDays: -1 }, { deleteArchivedAfterDays: 0.1 }, { cleanupIntervalHours: 0 }, { other: true }]) {
    assert.throws(() => normalizeConfig(config({ retention: invalid }), {}), /retention/);
  }
});

test("saved history archive requires delete scope, retains history and never starts Pi", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-history-archive-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, `${RESUME_ID}.jsonl`);
  const original = JSON.stringify({ type: "session", version: 3, id: RESUME_ID, cwd: "/workspace" }) + "\n";
  await writeFile(file, original);
  const profiles = { default: { cwd: "/workspace", sessionDir: root } };
  const first = await fixture(t, config({ profiles }));
  const path = `/v1/history/${RESUME_ID}?profile=default`;
  assert.equal((await request(first.baseUrl, path, { method: "DELETE", auth: false })).response.status, 401);
  const scoped = await fixture(t, config({ profiles, auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["sessions:read"] }] } }));
  assert.equal((await request(scoped.baseUrl, path, { method: "DELETE" })).response.status, 403);
  await createSession(first.baseUrl, { profile: "default", resume: RESUME_ID });
  assert.equal((await request(first.baseUrl, path, { method: "DELETE" })).response.status, 409);
  await first.runtime.close();
  const second = await fixture(t, config({ profiles }));
  assert.equal((await request(second.baseUrl, path, { method: "DELETE" })).response.status, 204);
  assert.equal((await request(second.baseUrl, path, { method: "DELETE" })).response.status, 204);
  assert.equal(second.spawns.length, 0);
  assert.equal(await readFile(file, "utf8"), original);
  assert.equal((await request(second.baseUrl, "/v1/history?profile=default")).body.sessions.length, 0);
  assert.equal((await request(second.baseUrl, "/v1/history?profile=default&includeArchived=true")).body.sessions[0].archived, true);
  assert.equal((await request(second.baseUrl, `/v1/history/${RESUME_ID}?profile=other`, { method: "DELETE" })).response.status, 400);
});

test("history move relocates JSONL across profiles and rejects active sessions", { skip: process.platform !== "linux" }, async (t) => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "pi-history-move-src-"));
  const targetRoot = await mkdtemp(join(tmpdir(), "pi-history-move-dst-"));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  t.after(() => rm(targetRoot, { recursive: true, force: true }));
  const file = join(sourceRoot, `2026-01-02T03-04-05-000Z_${RESUME_ID}.jsonl`);
  const original = [
    JSON.stringify({ type: "session", version: 3, id: RESUME_ID, cwd: "/workspace" }),
    JSON.stringify({ type: "session_info", name: "Moved" }),
    "",
  ].join("\n");
  await writeFile(file, original);
  const profiles = {
    default: { cwd: "/workspace", sessionDir: sourceRoot },
    agentbox: { cwd: "/workspace/agentbox", sessionDir: targetRoot },
  };
  const first = await fixture(t, config({ profiles }));
  const path = `/v1/history/${RESUME_ID}/move`;
  const move = (body, options = {}) => request(first.baseUrl, path, { method: "POST", body, ...options });
  assert.equal((await move({ profile: "default", targetProfile: "agentbox" }, { auth: false })).response.status, 401);
  const scoped = await fixture(t, config({
    profiles,
    auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["sessions:read"] }] },
  }));
  assert.equal((await request(scoped.baseUrl, path, {
    method: "POST", body: { profile: "default", targetProfile: "agentbox" },
  })).response.status, 403);
  for (const body of [
    null, {}, { profile: "default" }, { profile: "default", targetProfile: "default" },
    { profile: "default", targetProfile: "missing" }, { profile: "default", targetProfile: "agentbox", folder: 5 },
    { profile: "default", targetProfile: "agentbox", extra: true },
  ]) {
    assert.equal((await move(body)).response.status, 400);
  }
  await createSession(first.baseUrl, { profile: "default", resume: RESUME_ID });
  assert.equal((await move({ profile: "default", targetProfile: "agentbox", folder: "Work" })).response.status, 409);
  await first.runtime.close();

  const second = await fixture(t, config({ profiles }));
  const moved = await request(second.baseUrl, path, {
    method: "POST", body: { profile: "default", targetProfile: "agentbox", folder: "Work/Inbox" },
  });
  assert.equal(moved.response.status, 200);
  assert.deepEqual(moved.body, {
    id: RESUME_ID, profile: "agentbox", cwd: "/workspace/agentbox", folder: "Work/Inbox", archived: false,
  });
  assert.equal(second.spawns.length, 0);
  assert.equal((await request(second.baseUrl, "/v1/history?profile=default")).body.sessions.length, 0);
  const targetHistory = await request(second.baseUrl, "/v1/history?profile=agentbox");
  assert.equal(targetHistory.body.sessions[0].id, RESUME_ID);
  assert.equal(targetHistory.body.sessions[0].cwd, "/workspace/agentbox");
  assert.equal(targetHistory.body.sessions[0].name, "Moved");
  assert.deepEqual((await request(second.baseUrl, "/v1/session-folders?profile=agentbox")).body.folders, [
    { id: RESUME_ID, folder: "Work/Inbox" },
  ]);
  const destination = join(targetRoot, `2026-01-02T03-04-05-000Z_${RESUME_ID}.jsonl`);
  const header = JSON.parse((await readFile(destination, "utf8")).split("\n")[0]);
  assert.equal(header.cwd, "/workspace/agentbox");
  assert.equal(header.id, RESUME_ID);
  // Idempotent retry refreshes folder assignment without requiring the source file.
  const again = await request(second.baseUrl, path, {
    method: "POST", body: { profile: "default", targetProfile: "agentbox", folder: "" },
  });
  assert.equal(again.response.status, 200);
  assert.equal(again.body.folder, "");
  assert.deepEqual((await request(second.baseUrl, "/v1/session-folders?profile=agentbox")).body.folders, [
    { id: RESUME_ID, folder: "" },
  ]);
});

const BROWSER_SCOPES = [...ALL_SCOPES, "browser:read", "browser:control"];
function browserConfig(overrides = {}, enabled = true) {
  return { ...config({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: BROWSER_SCOPES }] }, ...overrides }), browser: { enable: enabled } };
}
test("browser settings persist across supervisor restart and apply only to new RPC children", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-browser-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browserSettingsPath = join(root, "browser.json");
  const cfg = browserConfig({
    auth: { tokens: [{ sha256: TOKEN_HASH, scopes: [...BROWSER_SCOPES, "browser:settings"] }] },
    profiles: { default: { cwd: "/workspace", sessionDir: "/sessions", env: { PI_RPC_BROWSER_IDLE_TIMEOUT_MS: "0" } } },
  });
  cfg.browser.idleTimeoutMs = 60_000;
  const path = "/v1/browser/settings";
  const first = await fixture(t, cfg, { browserSettingsPath });
  const get = (fixture) => request(fixture.baseUrl, path);
  const put = (fixture, idleTimeoutMs) => request(fixture.baseUrl, path, { method: "PUT", body: { idleTimeoutMs } });
  assert.deepEqual((await get(first)).body, { idleTimeoutMs: null, managedIdleTimeoutMs: 60_000, canWrite: true });
  await createSession(first.baseUrl);
  assert.equal(first.spawns[0].options.env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS, undefined, "profiles cannot set the supervisor preference");
  assert.equal((await put(first, 1_234_567)).body.idleTimeoutMs, 1_234_567);
  await createSession(first.baseUrl);
  assert.equal(first.spawns[1].options.env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS, "1234567");
  assert.equal(first.spawns[0].options.env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS, undefined);
  assert.equal((await put(first, 0)).body.idleTimeoutMs, 0);
  assert.equal((await stat(browserSettingsPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(browserSettingsPath, "utf8")), { idleTimeoutMs: 0 });
  await first.runtime.close();

  const second = await fixture(t, cfg, { browserSettingsPath });
  assert.equal((await get(second)).body.idleTimeoutMs, 0);
  await createSession(second.baseUrl);
  assert.equal(second.spawns[0].options.env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS, "0");
  assert.equal((await put(second, null)).body.idleTimeoutMs, null);
  await createSession(second.baseUrl);
  assert.equal(second.spawns[1].options.env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS, undefined);
  assert.deepEqual(JSON.parse(await readFile(browserSettingsPath, "utf8")), { idleTimeoutMs: null });
  assert.equal(second.runtime.config.limits.idleTimeoutMs, 10_000, "Pi session cleanup remains independent");
});

test("browser settings authorize writes separately and reject malformed requests", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-browser-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browserSettingsPath = join(root, "browser.json");
  const digest = (token) => createHash("sha256").update(token).digest("hex");
  const f = await fixture(t, browserConfig({ auth: { tokens: [
    { sha256: TOKEN_HASH, scopes: ["*"] },
    { sha256: digest("viewer"), scopes: BROWSER_SCOPES },
    { sha256: digest("chat"), scopes: ALL_SCOPES },
  ] } }), { browserSettingsPath });
  const path = "/v1/browser/settings", body = { idleTimeoutMs: 0 };
  assert.equal((await request(f.baseUrl, path, { auth: false })).response.status, 401);
  assert.equal((await request(f.baseUrl, path, { token: "chat" })).response.status, 403);
  assert.deepEqual((await request(f.baseUrl, path, { token: "viewer" })).body,
    { idleTimeoutMs: null, managedIdleTimeoutMs: 1_800_000, canWrite: false });
  assert.equal((await request(f.baseUrl, path, { token: "viewer", method: "PUT", body })).response.status, 403);
  assert.equal((await request(f.baseUrl, path, { method: "PUT", body, headers: { Origin: "https://other.example" } })).response.status, 403);
  for (const bad of [-1, 1, 9999, 10000.5, 3600001, "0", false, {}, [], { extra: true }]) {
    assert.equal((await request(f.baseUrl, path, { method: "PUT", body: { idleTimeoutMs: bad } })).response.status, 400);
  }
  assert.equal((await request(f.baseUrl, path, { method: "PUT", body: { ...body, profile: "default" } })).response.status, 400);
  assert.equal((await request(f.baseUrl, path, { method: "PUT", body: { idleTimeoutMs: "0".repeat(256) } })).response.status, 413);
  await assert.rejects(stat(browserSettingsPath), { code: "ENOENT" });
  assert.equal((await request(f.baseUrl, path, { method: "PUT", body })).response.status, 200);
  const disabled = await fixture(t, browserConfig({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["*"] }] } }, false), { browserSettingsPath });
  assert.equal((await request(disabled.baseUrl, path)).body.error.code, "browser_disabled");
  assert.equal((await request(disabled.baseUrl, path, { method: "PUT", body })).response.status, 404);
  await createSession(disabled.baseUrl);
  assert.equal(disabled.spawns[0].options.env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS, undefined);
});

test("failed browser settings writes leave the preference unchanged and can be retried", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-browser-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "state"), browserSettingsPath = join(dir, "browser.json");
  const f = await fixture(t, browserConfig({ auth: { tokens: [{ sha256: TOKEN_HASH, scopes: ["*"] }] } }), { browserSettingsPath });
  const path = "/v1/browser/settings";
  const put = (idleTimeoutMs) => request(f.baseUrl, path, { method: "PUT", body: { idleTimeoutMs } });
  await writeFile(dir, "not a directory");
  assert.equal((await put(0)).body.error.code, "browser_settings_unavailable");
  assert.equal((await request(f.baseUrl, path)).body.idleTimeoutMs, null);
  await rm(dir);
  assert.equal((await put(0)).body.idleTimeoutMs, 0);
});

const browserBase = (nativeSessionId) => ({ version: 1, nativeSessionId, browserSessionId: "browser-incarnation" });
const browserStatus = (nativeSessionId) => ({ ...browserBase(nativeSessionId), available: true, ready: false, ownership: "tab",
  capabilities: { liveView: true, takeover: true }, control: { mode: "agent" } });
const browserFrame = (nativeSessionId) => ({ ...browserBase(nativeSessionId), frameId: "frame-one", createdAt: Date.now(),
  width: 1280, height: 720, mimeType: "image/jpeg", data: Buffer.from([255, 216, 255, 217]).toString("base64"),
  refs: [{ ref: "@e1", role: "textbox", name: "<img onerror=alert(1)>" }], control: { mode: "agent" } });
const browserHeaders = (id, control = false) => ({ "X-Pi-Session-Id": id, ...(control ? { Origin: "https://client.example" } : {}) });

for (const enabled of [false, true]) test(`browser fd is exclusively supervisor-owned (enabled=${enabled})`, async (t) => {
  const cfg = browserConfig({ profiles: { default: { cwd: "/workspace", sessionDir: "/sessions", env: { PI_BROWSER_RPC_FD: "9" } } } }, enabled);
  const f = await fixture(t, cfg, { browserHandler: ({ nativeSessionId }) => browserStatus(nativeSessionId) });
  const id = await createSession(f.baseUrl);
  assert.deepEqual(f.spawns[0].options.stdio, enabled ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"]);
  assert.equal(f.spawns[0].options.env.PI_BROWSER_RPC_FD, enabled ? "3" : undefined);
  const result = await request(f.baseUrl, `/v1/sessions/${id}/browser`, { headers: browserHeaders(id) });
  assert.equal(result.response.status, enabled ? 200 : 503);
  if (enabled) {
    assert.deepEqual(result.body.permissions, { view: true, control: true });
    f.children[0].emit("exit", 0, null);
    assert.equal(f.children[0].stdio[3].destroyed, true);
  } else assert.equal(result.body.error.code, "browser_unavailable");
});

test("sandbox browser launch keeps only the intended browser and messaging bridge fds", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-browser-fd-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project"); await mkdir(cwd);
  const f = await fixture(t, browserConfig({ sandbox: { enable: true, executable: "/bin/bwrap" },
    profiles: { default: { cwd, sessionDir: join(root, "history") } } }), { realpath: sandboxRealpath });
  await createSession(f.baseUrl);
  const args = f.spawns[0].args;
  assert.equal(args.includes("--preserve-fds"), false);
  assert.equal(args[args.indexOf("pi-rpc-sandbox-bootstrap") + 4], "1");
  assert.equal(f.spawns[0].options.stdio.length, 7);
  assert.equal(f.spawns[0].options.env.PI_DEFAULTS_RPC_FD, "6");
  assert.equal(f.spawns[0].options.stdio[4], "ignore");
  assert.equal(f.spawns[0].options.env.PI_POST_BROKER_FD, "5");
});

test("browser routes require explicit scopes, profile rights, native binding and control Origin", async (t) => {
  let calls = 0;
  const f = await fixture(t, browserConfig(), { browserHandler: ({ nativeSessionId }) => { calls++; return browserStatus(nativeSessionId); } });
  const id = await createSession(f.baseUrl);
  const path = `/v1/sessions/${id}/browser`;
  for (const [options, status, code] of [
    [{ auth: false }, 401, "unauthorized"],
    [{}, 400, "invalid_session_precondition"],
    [{ headers: browserHeaders("bad") }, 400, "invalid_session_precondition"],
    [{ headers: browserHeaders(RESUME_ID) }, 409, "conversation_stale"],
    [{ headers: { ...browserHeaders(id), Origin: "https://evil.example" } }, 403, "origin_forbidden"],
    [{ method: "POST", headers: browserHeaders(id), body: { operation: "acquire", browserSessionId: "browser-incarnation" } }, 403, "origin_required"],
  ]) {
    const result = await request(f.baseUrl, options.method ? `${path}/control` : path, options);
    assert.equal(result.response.status, status);
    assert.equal(result.body.error.code, code);
  }
  assert.equal(calls, 0);
  for (const missing of ["sessions:read", "browser:read", "sessions:write", "browser:control"]) {
    const scopes = BROWSER_SCOPES.filter((scope) => scope !== missing);
    f.runtime.config.tokens[0].scopes = new Set(scopes);
    const control = missing.endsWith("write") || missing.endsWith("control");
    const result = await request(f.baseUrl, control ? `${path}/control` : path, {
      method: control ? "POST" : "GET", headers: browserHeaders(id, control),
      ...(control ? { body: { operation: "acquire", browserSessionId: "browser-incarnation" } } : {}),
    });
    assert.equal(result.response.status, 403, missing);
    assert.equal(result.body.error.code, "insufficient_scope");
    if (control) {
      const read = await request(f.baseUrl, path, { headers: browserHeaders(id) });
      assert.deepEqual(read.body.permissions, { view: true, control: false });
    }
  }
  f.runtime.config.tokens[0].scopes = new Set(["*"]);
  const session = f.runtime.sessions.get(id);
  session.profile.allowedCommands.delete("prompt");
  let result = await request(f.baseUrl, `${path}/control`, { method: "POST", headers: browserHeaders(id, true), body: { operation: "acquire", browserSessionId: "browser-incarnation" } });
  assert.equal(result.body.error.code, "command_forbidden");
  session.profile.allowedCommands.delete("get_state");
  result = await request(f.baseUrl, path, { headers: browserHeaders(id) });
  assert.equal(result.body.error.code, "command_forbidden");
});

test("control is narrow, principal is injected, responses are projected and never enter history", async (t) => {
  const seen = [];
  const f = await fixture(t, browserConfig(), { browserHandler: (req) => {
    seen.push(req);
    if (req.operation === "status") return { ...browserStatus(req.nativeSessionId), principal: "secret", leaseId: "secret", permissions: { control: false } };
    if (req.operation === "frame") return { ...browserFrame(req.nativeSessionId), serverTime: -1, principal: "secret", leaseId: "secret" };
    return { ...browserBase(req.nativeSessionId), leaseId: "lease-one", serverTime: -1, expiresAt: Date.now() + 30000, accepted: true, principal: "secret" };
  } });
  const id = await createSession(f.baseUrl), path = `/v1/sessions/${id}/browser`;
  const session = f.runtime.sessions.get(id), eventCount = session.events.records.length;
  for (const suffix of ["", "/frame"]) {
    const result = await request(f.baseUrl, path + suffix, { headers: browserHeaders(id) });
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    assert.equal(result.response.headers.get("cache-control"), "no-store");
    assert.equal(result.body.principal, undefined);
    assert.equal(result.body.leaseId, undefined);
    if (suffix) assert.ok(Number.isSafeInteger(result.body.serverTime) && result.body.serverTime >= result.body.createdAt);
    else assert.equal(result.body.serverTime, undefined);
  }
  for (const operation of ["acquire", "renew", "release", "input"]) {
    const body = { operation, browserSessionId: "browser-incarnation", ...(operation === "acquire" ? {} : { leaseId: "lease-one" }),
      ...(operation === "input" ? { frameId: "frame-one", request: { action: "click", ref: "@e1" } } : {}) };
    const result = await request(f.baseUrl, `${path}/control`, { method: "POST", headers: browserHeaders(id, true), body });
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.principal, undefined);
    if (["acquire", "renew"].includes(operation)) {
      assert.equal(result.body.leaseId, "lease-one");
      const remaining = result.body.expiresAt - result.body.serverTime;
      assert.ok(Number.isSafeInteger(result.body.serverTime) && remaining > 0 && remaining <= 30_000);
    } else {
      assert.equal(result.body.leaseId, undefined);
      assert.equal(result.body.serverTime, undefined);
    }
  }
  assert.equal(seen.length, 6);
  for (const requestBody of [{ action: "pointer", x: 0, y: 0 }, { action: "pointer", x: 1279, y: 719 }, { action: "type", text: "--config '世界'" }, { action: "wheel", x: 120, y: 200, deltaX: -20, deltaY: 100 }, { action: "resize", width: 390, height: 844 }]) {
    const result = await request(f.baseUrl, `${path}/control`, { method: "POST", headers: browserHeaders(id, true), body: { operation: "input", browserSessionId: "browser-incarnation", leaseId: "lease-one", frameId: "frame-one", request: requestBody } });
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    assert.deepEqual(seen.at(-1).payload.request, requestBody);
  }
  assert.match(seen[0].principal, /^[0-9a-f]{64}$/);
  assert.notEqual(seen[0].principal, TOKEN_HASH);
  assert.ok(seen.every((req) => req.principal === seen[0].principal && req.nativeSessionId === id));
  assert.equal(session.events.records.length, eventCount);
  assert.equal(f.children[0].input, "");
  for (const body of [
    { operation: "acquire", browserSessionId: "browser-incarnation", principal: "attacker" },
    { operation: "cdp", browserSessionId: "browser-incarnation" },
    ...[{ action: "open", url: "file:///tmp/private" }, { action: "open", url: "https://user:pass@example.com" },
      { action: "evaluate", script: "1" }, { action: "click", ref: "#selector" }, { action: "scroll", amount: 2001 },
      { action: "press", key: "--flag" }, { action: "reload", path: "/tmp" },
      { action: "pointer", x: -1, y: 0 }, { action: "pointer", x: 2560, y: 0 }, { action: "pointer", x: 0, y: 1600 }, { action: "pointer", x: 1.5, y: 0 }, { action: "pointer", x: 1, y: 1, button: "right" },
      { action: "type", text: "" }, { action: "type", text: "bad\0" }, { action: "wheel", x: 0, y: 0, deltaX: 0, deltaY: 0 }, { action: "wheel", x: 0, y: 0, deltaX: 0, deltaY: 2001 }, { action: "resize", width: 319, height: 844 }, { action: "resize", width: 390, height: 1601 }].map((request) => ({ operation: "input", browserSessionId: "browser-incarnation", leaseId: "lease-one", frameId: "frame-one", request })),
  ]) {
    const result = await request(f.baseUrl, `${path}/control`, { method: "POST", headers: browserHeaders(id, true), body });
    assert.equal(result.response.status, 400, JSON.stringify(body));
    assert.equal(result.body.error.code, "invalid_browser_request");
  }
  assert.equal(seen.length, 11);
});

for (const mutate of [
  (data) => ({ ...data, data: "not-base64" }),
  (data) => ({ ...data, data: Buffer.from("not-jpeg").toString("base64") }),
  (data) => ({ ...data, data: Buffer.alloc(600 * 1024 + 1, 255).toString("base64") }),
  (data) => ({ ...data, width: 999999 }),
  (data) => ({ ...data, url: "ws://127.0.0.1/private-cdp" }),
  (data) => ({ ...data, url: "https://user:private@example.test/" }),
  (data) => ({ ...data, refs: [{ ref: "@e1", role: "textbox", name: "x".repeat(513) }] }),
  (data) => ({ ...data, refs: Array.from({ length: 101 }, (_, i) => ({ ref: `@e${i + 1}`, role: "button", name: "" })) }),
  (data) => ({ ...data, nativeSessionId: RESUME_ID }),
]) test("malformed bridge frame fails closed without exposing payload", async (t) => {
  const f = await fixture(t, browserConfig(), { browserHandler: ({ nativeSessionId }) => mutate(browserFrame(nativeSessionId)) });
  const id = await createSession(f.baseUrl);
  const result = await request(f.baseUrl, `/v1/sessions/${id}/browser/frame`, { headers: browserHeaders(id) });
  assert.equal(result.response.status, 502);
  assert.deepEqual(result.body, { error: { code: "browser_failed", message: "Browser operation failed" } });
  assert.equal(f.children[0].stdio[3].destroyed, true);
});

for (const race of ["replace", "native", "exit", "lock"]) test(`browser result cannot cross ${race} race`, async (t) => {
  let resolve, started;
  const arrived = new Promise((r) => { started = r; });
  const f = await fixture(t, browserConfig(), { browserHandler: ({ nativeSessionId }) => {
    started(); return new Promise((r) => { resolve = () => r(browserStatus(nativeSessionId)); });
  } });
  const id = await createSession(f.baseUrl), session = f.runtime.sessions.get(id);
  const pending = request(f.baseUrl, `/v1/sessions/${id}/browser`, { headers: browserHeaders(id) });
  await arrived;
  if (race === "replace") f.runtime.sessions.set(id, { ...session });
  if (race === "native") session.nativeSessionId = RESUME_ID;
  if (race === "exit") f.children[0].emit("exit", 0, null);
  if (race === "lock") session.conversationLocked = true;
  resolve();
  const result = await pending;
  assert.equal(result.response.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.ready, undefined);
  f.runtime.sessions.set(id, session);
  session.conversationLocked = false;
});

test("permanently closed browser bridge has a distinct restart-required error", async (t) => {
  const f = await fixture(t, browserConfig(), { browserHandler: ({ nativeSessionId }) => browserStatus(nativeSessionId) });
  const id = await createSession(f.baseUrl);
  f.runtime.sessions.get(id).browserChannel.close();
  const result = await request(f.baseUrl, `/v1/sessions/${id}/browser`, { headers: browserHeaders(id) });
  assert.equal(result.response.status, 503);
  assert.equal(result.body.error.code, "browser_bridge_closed");
  assert.match(result.body.error.message, /Restart the conversation process/);
});

test("pending browser work blocks idle cleanup", async (t) => {
  let now = Date.now(), resolve, started;
  const arrived = new Promise((r) => { started = r; });
  const f = await fixture(t, browserConfig({ limits: { idleTimeoutMs: 100, cleanupIntervalMs: 100 } }), {
    now: () => now,
    browserHandler: ({ nativeSessionId }) => { started(); return new Promise((r) => { resolve = () => r(browserStatus(nativeSessionId)); }); },
  });
  const id = await createSession(f.baseUrl);
  const pending = request(f.baseUrl, `/v1/sessions/${id}/browser`, { headers: browserHeaders(id) });
  await arrived;
  now += 10000;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(f.children[0].signals.length, 0);
  assert.equal(f.runtime.sessions.get(id).browserPending, 1);
  resolve();
  assert.equal((await pending).response.status, 200);
  assert.equal(f.runtime.sessions.get(id).browserPending, 0);
});
