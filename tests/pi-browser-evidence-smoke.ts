// Synthetic integration: real sandboxed managed engine, recorder, private
// bridge and RPC HTTP server. Only Pi model execution/child spawn is simulated.
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { duplexPair, PassThrough } from "node:stream"
import { createServer } from "node:http"
import { spawnSync } from "node:child_process"
import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { createRuntime } from "../rpc-runtime/runtime.mjs"
import { snapshotRef } from "./browser-smoke-helpers.ts"
import { createPiBrowserExtension } from "../extensions/pi-browser.ts"

const [executable, chromium, ffmpeg] = process.argv.slice(2)
assert(executable && chromium && ffmpeg, "Pass absolute agent-browser, Chromium wrapper and FFmpeg executables")
const shared = process.argv.includes("--shared"), identity = shared ? "default" : "demo"
const dir = await fs.mkdtemp(join(tmpdir(), "relay-"))
const relay = join(dir, "ffmpeg")
await fs.writeFile(relay, `#!${process.execPath}\n${await fs.readFile(resolve("extensions/browser-encoder-relay.mjs"), "utf8")}`, { mode: 0o700 })
const site = createServer((_req, res) => {
  res.setHeader("Content-Type", "text/html")
  res.end(`<body style="background:red;transition:background .4s"><input aria-label="state"><button onclick="document.body.style.background='blue';this.textContent=document.querySelector('input').value">Save</button>`)
})
site.listen(0, "127.0.0.1"); await once(site, "listening")
const token = randomUUID(), headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
const config = { browser: { enable: true, recording: true, delegation: shared ? "tabs" : "isolated", allowedDomains: shared ? [] : ["127.0.0.1"], maxOutputChars: 16000, commandTimeoutMs: 30000, idleTimeoutMs: 1800000 },
  piRpcApi: { host: "127.0.0.1", port: 0, executable: "/bin/pi", auth: { tokens: [{ sha256: createHash("sha256").update(token).digest("hex"), scopes: ["*"] }] },
    profiles: { default: { cwd: process.cwd() } }, limits: { shutdownGraceMs: 10, killGraceMs: 10 } } }
const [client, server] = duplexPair()
const child: any = Object.assign(new EventEmitter(), { stdio: [null, null, null, client], stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  kill() { queueMicrotask(() => child.emit("exit", 0, null)); return true } })
const runtime = createRuntime(config, { realpath: () => "/nix/store/00000000000000000000000000000000-pi/bin/pi",
  spawn(_file, _args, { env }) { child.env = env; return child } })
const hooks = new Map(), events = new EventEmitter(); let tool: any, root: string | undefined
try {
  const address = await runtime.listen(), url = `http://127.0.0.1:${address.port}/v1/sessions`
  const created = await fetch(url, { headers, method: "POST", body: JSON.stringify({ verificationEvidence: true }) })
  const { session } = await created.json(), id = session.id
  assert.equal(session.verificationEvidence, 1)
  const ctx = { sessionManager: { getSessionId: () => id } }
  createPiBrowserExtension({ env: { ...child.env, PI_BROWSER_EXECUTABLE: executable, PI_BROWSER_CHROMIUM: chromium, PI_BROWSER_RELAY: relay, PI_BROWSER_FFMPEG: ffmpeg },
    readConfig: async () => config, rpcInput: child.stdin, bridgeStream: server })({ events, on: (key, value) => hooks.set(key, value), registerTool: value => { tool = value } } as any)
  await hooks.get("session_start")({}, ctx)
  events.emit("agentbox:browser-delegation", { reply: env => { root = env.PI_BROWSER_ROOT } })
  assert(root)
  async function run(action: string, params = {}, signal?: AbortSignal) {
    const toolCallId = randomUUID()
    const result = await tool.execute(toolCallId, { action, identity, ...params }, signal, undefined, ctx)
    child.stdout.write(JSON.stringify({ type: "tool_execution_end", toolName: "browser", isError: false, toolCallId, result }) + "\n")
    return result
  }
  await run("open", { url: `http://127.0.0.1:${(site.address() as any).port}/` })
  await assert.rejects(run("record_start"), { code: "browser_record_lost" })
  await run("fill", { ref: snapshotRef(await run("snapshot"), "textbox", "state"), text: "Synthetic saved" })
  const button = snapshotRef(await run("snapshot"), "button", "Save")
  await run("record_start")
  assert.equal((await run("status")).details.browser.recording, identity)
  await assert.rejects(run("record_start"), { code: "browser_record_active" })
  if (!shared) await assert.rejects(run("record_stop", { identity: "default" }), { code: "browser_record_lost" })
  await sleep(650)
  await run("click", { ref: button })
  await sleep(900)
  const jpeg = await run("screenshot", { evidence: true, save: true })
  assert.equal(jpeg.details.artifact.delivery, "inline")
  assert.notEqual(jpeg.details.evidence.id, jpeg.details.artifact.id)
  await fs.unlink(jpeg.details.artifact.savedPath)
  const video = await run("record_stop")
  await assert.rejects(run("record_stop"), { code: "browser_record_inactive" })
  snapshotRef(await run("snapshot"), "button", "Synthetic saved")
  await run("record_start")
  assert.equal((await run("record_discard")).details.evidence, undefined)
  await run("record_start")
  const status = (await run("status")).details.browser
  const channel = runtime.sessions.get(id).browserChannel
  const request = (operation, payload) => channel.request(id, operation, { identity, browserSessionId: status.browserSessionId, ...payload }, "1".repeat(64))
  const lease = await request("acquire", {})
  assert.equal((await run("status")).details.browser.recording, null)
  await request("release", { leaseId: lease.leaseId })
  await assert.rejects(run("record_stop"), { code: "browser_record_lost" })
  await run("snapshot")
  await run("record_start")
  await run("tab_new")
  await assert.rejects(run("record_stop"), { code: "browser_record_lost" })
  await run("resize", { width: 1920, height: 1080 })
  await assert.rejects(run("record_start"), { code: "browser_evidence_limit" })
  const plain = await run("resize", { width: 1280, height: 720 })
  assert.equal(plain.details.evidence, undefined)
  assert.equal((await run("screenshot")).details.evidence, undefined)
  if (process.argv.includes("--timeout")) {
    await run("record_start")
    await sleep(61500)
    assert.equal((await run("status")).details.browser.recording, null)
    await assert.rejects(run("record_stop"), { code: "browser_evidence_limit" })
    await run("close")
    await run("open", { url: `http://127.0.0.1:${(site.address() as any).port}/` })
    await run("snapshot")
  }
  const abort = new AbortController()
  await run("record_start", {}, abort.signal)
  abort.abort()
  for (let i = 0; i < 60 && (await run("status")).details.browser.recording; i++) await sleep(100)
  assert.equal((await run("status")).details.browser.recording, null)
  await assert.rejects(run("record_stop"), { code: "browser_record_lost" })
  await run("close")
  await run("open", { url: `http://127.0.0.1:${(site.address() as any).port}/` })
  await run("snapshot"); await run("record_start")
  config.browser.recording = false
  await assert.rejects(run("record_stop"), { code: "browser_evidence_unsupported" })
  await run("close"); await hooks.get("agent_end")()
  child.stdout.write('{"type":"agent_settled"}\n')
  for (const result of [jpeg, video]) {
    const meta = result.details.evidence
    const response = await fetch(`${url}/${id}/artifacts/${meta.id}`, { headers })
    assert.equal(response.status, 200); assert.equal(response.headers.get("content-type"), meta.mimeType)
    const input = Buffer.from(await response.arrayBuffer()); assert.equal(input.length, meta.bytes)
    const decoded = spawnSync(ffmpeg, ["-v", "error", "-xerror", "-i", "pipe:0", "-vf", "crop=16:16,scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input })
    assert.equal(decoded.status, 0)
    const pixels = decoded.stdout
    assert(pixels.at(-1)! > 180, `final blue state: ${pixels.subarray(-3).toString("hex")}`)
    if (result === video) {
      assert(pixels[0] > 180, "initial red state")
      assert(pixels.some((v, i) => i % 3 === 0 && v > 30 && v < 220), "transition between calls")
      assert.equal(Math.round(pixels.length / 3 * 1000 / 12), meta.durationMs)
      assert(meta.durationMs >= 1500 && meta.durationMs < 15000)
    } else assert.equal(input.toString("base64"), result.content[1].data)
    console.log(meta.mimeType, meta.bytes, meta.durationMs ?? "inline match")
  }
} finally {
  await hooks.get("session_shutdown")?.()
  await runtime.close(); site.close(); await fs.rm(dir, { recursive: true, force: true })
  if (root) await assert.rejects(fs.stat(root), { code: "ENOENT" })
}
