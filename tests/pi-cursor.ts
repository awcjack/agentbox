import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { oauthResolver, serveOAuth } from "../rpc-runtime/codex-auth.mjs"
import { mkdtempSync, rmSync } from "node:fs"
import http2 from "node:http2"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// Load all three bundled extensions with Pi's real peer-import aliases. This
// catches missing transitive dependencies and incompatible provider APIs,
// without using an account, OAuth browser, or model request.
const [cursorExtension, piDir, agentboxExtension, postExtension] = process.argv.slice(2).map((path) => resolve(path))
assert.ok(cursorExtension && piDir && agentboxExtension && postExtension,
  "usage: pi-cursor.ts <Cursor extension> <Pi package root> <Agentbox extension> <pi-post extension>")
const root = mkdtempSync(join(tmpdir(), "agentbox-pi-cursor-test-"))
const savedEnv = { ...process.env }
const nativeFetch = globalThis.fetch
const nativeConnect = http2.connect
let networkAttempts = 0

try {
  process.env.PI_CODING_AGENT_DIR = join(root, "agent")
  process.env.CURSOR_CONFIG_DIR = join(root, "cursor")
  process.env.PI_CURSOR_CACHE_DIR = join(root, "cache")
  process.env.PI_CURSOR_LIFECYCLE_LOG = join(root, "lifecycle.jsonl")
  process.env.PI_CURSOR_SYSTEM_CREDENTIALS = "0"
  process.env.PI_OFFLINE = "1"
  for (const key of ["CURSOR_ACCESS_TOKEN", "CURSOR_USAGE_SESSION_TOKEN", "PI_PROXY_CURSOR", "PI_PROXY", "HTTPS_PROXY", "https_proxy", "PI_CURSOR_UNARY_BRIDGE", "PI_RPC_CODEX_AUTH_SOCKET"]) delete process.env[key]

  const rejectNetwork = () => {
    networkAttempts++
    throw new Error("Extension loading must not contact Cursor")
  }
  globalThis.fetch = rejectNetwork
  http2.connect = rejectNetwork as typeof http2.connect
  syncBuiltinESMExports()

  const { loadExtensions } = await import(pathToFileURL(join(piDir, "dist/core/extensions/loader.js")).href)
  const { extensions, errors, runtime } = await loadExtensions(
    [agentboxExtension, postExtension, cursorExtension], root,
  )
  assert.deepEqual(errors, [], "all bundled extensions must load together")
  assert.equal(extensions.length, 3)
  assert.ok(extensions[0].handlers.has("tool_call"), "Agentbox guards remain registered")
  assert.ok(extensions[1].tools.has("send_message"), "pi-post remains available")

  const cursor = extensions[2]
  const registration = runtime.pendingProviderRegistrations.find(({ name }: any) => name === "cursor")
  assert.ok(registration, "Cursor provider must be registered without credentials")
  const { config } = registration
  assert.ok(config.models.length > 0, "offline fallback models must be available")
  assert.equal(typeof config.streamSimple, "function", "native streaming must be registered")
  assert.equal(typeof config.oauth.login, "function", "Cursor browser login must be available")
  assert.equal(typeof config.oauth.refreshToken, "function", "stored credentials must support refresh")

  const notices: string[] = []
  const ctx = { hasUI: true, ui: { notify: (message: string) => notices.push(message) } }
  for (const name of ["cursor.models", "cursor.doctor", "cursor.usage"]) {
    assert.ok(cursor.commands.has(name), `${name} must be available`)
  }
  await cursor.commands.get("cursor.models").handler("", ctx)
  assert.match(notices.pop()!, /Cursor models \([1-9]/)
  await cursor.commands.get("cursor.doctor").handler("", ctx)
  const diagnostics = notices.pop()!
  assert.match(diagnostics, /provider=cursor/)
  assert.match(diagnostics, /tokenSource=none/)
  assert.equal(networkAttempts, 0, "loading and offline diagnostics must work without network")
  // Exercise the real provider with independent synthetic CLI and RPC stores.
  // A running RPC child must not spend its stale refresh token, even when the
  // extension goes around Pi's OAuth hooks for discovery or streaming.
  const { AuthStorage } = await import(pathToFileURL(join(piDir, "dist/core/auth-storage.js")).href)
  const sharedPath = join(root, "shared.json")
  const shared = AuthStorage.create(sharedPath)
  const sandbox = AuthStorage.create()
  const login = (id: string, expires = Date.now() + 3600000) => ({ type: "oauth", access: id, refresh: `refresh-${id}`, expires })
  const stale = login("spent", 0)
  await sandbox.modify("cursor", async () => stale)
  await shared.modify("cursor", async () => login("invalid", 0))
  const bridge = await serveOAuth(oauthResolver(piDir, sharedPath))
  try {
    process.env.PI_AGENTBOX_RPC = "1"
    process.env.PI_WORKFLOW_CHILD = "1"
    process.env.PI_RPC_CODEX_AUTH_SOCKET = bridge.path
    delete process.env.PI_OFFLINE
    const calls: string[] = []
    const discovery: string[] = []
    globalThis.fetch = async (url, options) => {
      const authorization = new Headers(options?.headers).get("authorization")
      calls.push(`${url} ${authorization}`)
      if (String(url) === "https://api2.cursor.sh/auth/exchange_user_api_key") {
        if (authorization === "Bearer refresh-invalid") return Response.json({ message: "Invalid User API Key" }, { status: 401 })
        if (authorization === "Bearer refresh-current") return Response.json({ accessToken: "rotated", refreshToken: "next" })
      }
      if (String(url).endsWith("/GetCurrentPeriodUsage")) return Response.json({})
      throw new Error("Unexpected network request")
    }
    http2.connect = (() => Object.assign(new EventEmitter(), {
      close() {}, destroy() {},
      request(headers: Record<string, string>) {
        discovery.push(headers.authorization)
        const stream = Object.assign(new EventEmitter(), { end() {
          stream.emit("response", { ":status": 200 })
          // GetUsableModelsResponse.models[0].model_id = grok-4.7
          if (headers[":path"].endsWith("/GetUsableModels")) stream.emit("data", Buffer.from("\x0a\x0a\x0a\x08grok-4.7"))
          stream.emit("end")
        } })
        return stream
      },
    })) as unknown as typeof http2.connect
    syncBuiltinESMExports()
    const { ModelRuntime } = await import(pathToFileURL(join(piDir, "dist/core/model-runtime.js")).href)
    const models = await ModelRuntime.create({ credentials: sandbox, refreshOnCreate: false })
    models.registerProvider("cursor", config, { refresh: false })
    await assert.rejects(models.getAuth("cursor"), /OAuth refresh failed for cursor/)
    assert.deepEqual(await sandbox.read("cursor"), stale)
    await shared.modify("cursor", async () => login("current", 0))
    const [auth, child] = await Promise.all([models.getAuth("cursor"), config.oauth.refreshToken(stale)])
    assert.equal(auth.auth.apiKey, "cursor-native")
    assert.equal(child.access, "rotated")
    assert.equal(child.refresh, "")
    assert.equal((await sandbox.read("cursor")).refresh, "")
    assert.equal((await shared.read("cursor")).refresh, "next")
    assert.deepEqual(calls, ["refresh-invalid", "refresh-current"].map(id => `https://api2.cursor.sh/auth/exchange_user_api_key Bearer ${id}`))
    const result = await models.refresh({ providers: ["cursor"], signal: AbortSignal.timeout(3000) })
    assert.equal(result.errors.size, 0)
    assert.ok(models.getAvailableSnapshot().some(({ provider, id }: any) => provider === "cursor" && id === "grok-4.7"), "first RPC model list awaits cold discovery")
    assert.deepEqual(discovery, ["Bearer rotated", "Bearer rotated"])
    await shared.modify("cursor", async () => login("signed-in-again"))
    config.oauth.getApiKey(login("cached"))
    // /cursor.usage uses the same cached getAccessToken callback as streamSimple.
    await cursor.commands.get("cursor.usage").handler("", ctx)
    assert.match(calls.at(-1)!, /GetCurrentPeriodUsage Bearer signed-in-again$/)
    await shared.delete("cursor")
    await assert.rejects(config.oauth.refreshToken(stale), /cursor login/)
    await cursor.commands.get("cursor.usage").handler("", ctx)
    assert.equal(calls.length, 3, "logout must not fall back to cached access or private refresh")
  } finally {
    await bridge.close()
  }
  console.log("pi-cursor integration tests passed")
} finally {
  globalThis.fetch = nativeFetch
  http2.connect = nativeConnect
  syncBuiltinESMExports()
  process.env = savedEnv
  rmSync(root, { recursive: true, force: true })
}
