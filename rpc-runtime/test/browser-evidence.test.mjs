import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { duplexPair, PassThrough } from "node:stream";
import { createRuntime } from "../runtime.mjs";
import { serveBrowserChannel } from "../browser-channel.mjs";

// Synthetic fd peer: validate authorization/storage, not media decode (the
// real native/FFmpeg smoke covers that separately).
async function fixture(t, enabled = true) {
  let now = Date.now();
  const tokens = ["owner", "other", "unscoped"].map((name, index) => ({
    sha256: createHash("sha256").update(name).digest("hex"), scopes: index === 2 ? ["sessions:read", "sessions:create"] : ["*"],
  }));
  const runtime = createRuntime({ browser: { enable: true, recording: enabled }, piRpcApi: {
    host: "127.0.0.1", port: 0, executable: "/bin/pi", auth: { tokens },
    profiles: { default: { cwd: "/workspace", env: { PI_RPC_BROWSER_EVIDENCE: "spoof" } } }, limits: { shutdownGraceMs: 10, killGraceMs: 10 },
  } }, {
    now: () => now, realpath: () => "/nix/store/00000000000000000000000000000000-pi/bin/pi",
    spawn(_file, _args, { env }) {
      const [client, server] = duplexPair();
      const child = Object.assign(new EventEmitter(), { env, stdio: [null, null, null, client], stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { queueMicrotask(() => child.emit("exit", 0, null)); return true; } });
      child.channel = serveBrowserChannel(server, () => ({}));
      return child;
    },
  });
  t.after(() => runtime.close());
  const address = await runtime.listen();
  const http = (path, method = "GET", token = "owner", body) => fetch(`http://127.0.0.1:${address.port}/v1/sessions${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  async function create(body = { verificationEvidence: true }) {
    const res = await http("", "POST", "owner", body);
    assert.equal(res.status, 201);
    const { session: { id } } = await res.json(), session = runtime.sessions.get(id);
    const { child } = session;
    const browser = { identity: "demo", nativeSessionId: id, ownerSessionId: id, delegated: false, browserSessionId: `a${"0".repeat(24)}` };
    const bytes = Buffer.alloc(550000, 42);
    bytes.writeUInt16BE(0xffd8); bytes.writeUInt16BE(0xffd9, bytes.length - 2);
    async function stage(overrides = {}, data = bytes) {
      const toolCallId = randomUUID();
      const evidence = await child.channel.evidence({ ...browser, toolCallId, kind: "screenshot", ...overrides }, data, AbortSignal.timeout(3000));
      const event = { type: "tool_execution_end", toolName: "browser", isError: false, toolCallId, result: { details: { browser: { ...browser }, evidence } } };
      return { path: `/${id}/artifacts/${evidence.id}`, event, commit: changes => session.onRecord({ ...event, ...changes }) };
    }
    return { id, session, stage, bytes };
  }
  return { http, create, advance: ms => { now += ms; } };
}

test("fresh explicit verification only; profile variables and ordinary callers cannot enable the reverse bridge", async t => {
  const { http, create } = await fixture(t, false);
  assert.equal((await http("", "POST", "owner", { verificationEvidence: true })).status, 409);
  assert.equal((await http("", "POST", "unscoped", { verificationEvidence: true })).status, 403);
  assert.equal((await http("", "POST", "owner", { verificationEvidence: true, resume: randomUUID() })).status, 400);
  assert.equal((await http("", "POST", "owner", { verificationEvidence: "true" })).status, 400);
  const regular = await create({});
  assert.equal(regular.session.child.env.PI_RPC_BROWSER_EVIDENCE, undefined);
  await assert.rejects(regular.stage(), { code: "browser_evidence_failed" });
});

test("artifact GET/DELETE require owner, scope and exact session; completion survives, release and deletion revoke", async t => {
  const { http, create } = await fixture(t);
  const a = await create(), b = await create();
  assert.equal(a.session.child.env.PI_RPC_BROWSER_EVIDENCE, a.id);
  const first = await a.stage();
  assert.equal((await http(first.path)).status, 404, "not registered until success");
  first.commit(); a.session.onRecord({ type: "agent_settled" });
  for (const method of ["GET", "DELETE"]) {
    assert.equal((await http(first.path, method, "bad")).status, 401);
    assert.equal((await http(first.path, method, "unscoped")).status, 403);
    assert.equal((await http(first.path, method, "other")).status, 404);
    assert.equal((await http(first.path.replace(a.id, b.id), method)).status, 404);
  }
  assert.equal((await http(`/${a.id}/rpc`, "POST", "other", { type: "prompt", message: "no" })).status, 403);
  const response = await http(first.path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.equal(response.headers.get("content-length"), String(a.bytes.length));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), a.bytes);
  assert.equal((await http(first.path, "DELETE")).status, 204);
  assert.equal((await http(first.path)).status, 404);
  const second = await a.stage(); second.commit();
  assert.equal((await http(`/${a.id}`, "DELETE")).status, 204);
  assert.equal((await http(second.path)).status, 404);
  assert.equal(a.session.evidence.retained(), false);
});

test("untrusted event, failed tool, mismatched call, incarnation or delegation cannot publish fd bytes", async t => {
  const { create, http, advance } = await fixture(t);
  const a = await create();
  for (const changes of [{ toolName: "bash" }, { isError: true }, { toolCallId: "foreign" }, { delegated: true }, { identity: "default" }, { browserSessionId: "wrong" }]) {
    const item = await a.stage();
    Object.assign(item.event.result.details.browser, changes);
    item.commit(changes);
    assert.equal((await http(item.path)).status, 404);
    advance(16000);
    assert(!a.session.evidence.retained());
  }
  const item = await a.stage(); item.commit(); advance(900001);
  assert.equal((await http(item.path)).status, 404);
  assert(!a.session.evidence.retained());
});

test("fd staging rejects wrong native session, malformed and oversized payloads and limits aggregate retention", async t => {
  const { create } = await fixture(t);
  const a = await create();
  await assert.rejects(a.stage({ nativeSessionId: randomUUID() }), { code: "browser_evidence_failed" });
  await assert.rejects(a.stage({}, Buffer.alloc(20)), { code: "browser_evidence_failed" });
  await assert.rejects(a.stage({}, Buffer.alloc(600 * 1024 + 1)), { code: "browser_evidence_limit" });
  await assert.rejects(a.stage({ kind: "recording", durationMs: 60001 }), { code: "browser_evidence_failed" });
  const data = Buffer.alloc(10 * 1024 * 1024); data.writeUInt32BE(0x1a45dfa3);
  const video = { kind: "recording", durationMs: 2000 };
  for (let i = 0; i < 3; i++) (await a.stage(video, data)).commit();
  await assert.rejects(a.stage(video, data), { code: "browser_evidence_limit" });
});
