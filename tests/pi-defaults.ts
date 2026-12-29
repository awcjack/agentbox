import { strict as assert } from "node:assert"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createAgentboxDefaultsStore, createPiPolicyExtension } from "../extensions/pi-policy.ts"

function harness(saved: unknown, available = true, overrides: any = {}) {
  const handlers = new Map<string, any>(), commands = new Map<string, any>(), events = new Map<string, any>()
  let settings: Record<string, unknown> = { agentboxAutoDefault: saved, theme: "dark" }, writes = 0
  const thinking: string[] = []
  const notices: string[] = [], selected: any[] = [], entries: any[] = [], statuses = new Map<string, string>()
  let confirmed = false
  const ctx: any = { cwd: "/workspace", hasUI: true, mode: "tui", model: { provider: "example", id: "model" }, thinkingLevel: "medium",
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined, getHeader: () => ({}), getEntries: () => entries },
    ui: { setStatus(key: string, value: string) { statuses.set(key, value) }, select: async () => "Deny", notify: (text: string) => notices.push(text),
      confirm: async (_title: string, warning: string) => { assert.match(warning, /broad authorization/); return confirmed } } }
  createPiPolicyExtension({
    env: {}, argv: [], realpath: async p => p, signal() {},
    readFile: async () => JSON.stringify({ version: 1, defaultDecision: "ask", rules: [
      { tools: ["write"], patterns: ["*"], decision: "deny" },
    ], auto: { enable: available } }),
    defaultsStore: async () => ({ read: () => settings,
      setDefaults: async (provider, model, thinking, auto) => { writes++; Object.assign(settings, {
        defaultProvider: provider, defaultModel: model, agentboxDefaultModel: { provider, model },
        defaultThinkingLevel: thinking, agentboxDefaultThinkingLevel: thinking, agentboxAutoDefault: auto,
      }) },
      setAuto: async enabled => { writes++; settings.agentboxAutoDefault = enabled },
      setThinking: async level => { writes++; Object.assign(settings, { defaultThinkingLevel: level, agentboxDefaultThinkingLevel: level }) },
      setModel: async (provider, model) => { writes++; Object.assign(settings, { defaultProvider: provider, defaultModel: model, agentboxDefaultModel: { provider, model } }) },
    }),
    ...overrides,
  })({ on: (name: string, fn: any) => handlers.set(name, fn), registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
    setModel: async (model: any) => { selected.push(model); ctx.model = model; ctx.thinkingLevel = "medium"; return true },
    getThinkingLevel: () => ctx.thinkingLevel,
    setThinkingLevel: (level: string) => { thinking.push(level); ctx.thinkingLevel = level },
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    events: { on: (name: string, fn: any) => events.set(name, fn) } } as any)
  return { ctx, notices, settings, selected, thinking, entries, statuses, confirm: () => { confirmed = true }, writes: () => writes,
    start: (reason?: string) => handlers.get("session_start")({ reason }, ctx),
    event: (name: string) => handlers.get(name)({}, ctx),
    command: (args: string) => commands.get("agentbox-defaults").handler(args, ctx),
    enabled: () => { let result = false; events.get("agentbox:auto-query")({ reply: (v: boolean) => result = v }); return result },
    tool: (toolName: string, input: any) => handlers.get("tool_call")({ toolName, input }, ctx),
  }
}
for (const saved of [undefined, false, "true", 1, {}, true]) {
  for (const reason of [undefined, "startup", "new", "resume", "reload", "fork"]) {
    const h = harness(saved)
    await h.start(reason)
    assert.equal(h.enabled(), saved === true && ["startup", "new"].includes(reason!))
  }
}
for (const overrides of [
  { env: { PI_WORKFLOW_CHILD: "1" } },
  { env: { PI_WORKFLOW_APPROVAL_VERSION: "1" } },
  { defaultsStore: async () => { throw Error("unreadable") } },
  { defaultsStore: async () => ({ read() { throw Error("invalid JSON") } }) },
  { readFile: async () => "{" },
]) {
  const probe = harness(true, true, overrides)
  await probe.start("startup")
  assert.equal(probe.enabled(), false)
}
const rpc = harness(true)
rpc.ctx.mode = "rpc"
await rpc.start("startup")
assert.equal(rpc.enabled(), true)
assert.deepEqual(rpc.entries, [{ type: "custom", customType: "agentbox-auto-mode", data: { version: 1, sessionId: "test-session", mode: "on" } }])
const reopened = harness(false)
reopened.ctx.mode = "rpc"
reopened.entries.push(...rpc.entries)
await reopened.start("resume")
assert.equal(reopened.enabled(), true, "reopen uses the original RPC session choice even when the global default is now off")

const disabled = harness(true, false)
await disabled.start("new")
assert.equal(disabled.enabled(), false)
for (const type of ["message", "compaction", "branch_summary"]) {
  const h = harness(true)
  h.ctx.sessionManager.getEntries = () => [{ type }]
  await h.start("startup")
  assert.equal(h.enabled(), false)
}
const fork = harness(true)
fork.settings.agentboxDefaultModel = { provider: "saved", model: "saved" }
fork.ctx.sessionManager.getHeader = () => ({ parentSession: "parent" })
await fork.start("startup")
assert.equal(fork.enabled(), false)
assert.deepEqual(fork.selected, [])
const h = harness(true)
await h.start("new")
assert.equal(h.enabled(), true)
assert.equal(await h.tool("read", { path: "README.md" }), undefined)
assert.equal((await h.tool("write", { path: "README.md" })).block, true)
assert.equal((await h.tool("write", { path: "/etc/pi/agentbox-policy.json" })).block, true)
await h.command("auto off")
assert.equal(h.settings.agentboxAutoDefault, false)
assert.equal(h.enabled(), true)
await h.command("auto on")
assert.equal(h.writes(), 1)
h.ctx.hasUI = false
await h.command("auto on")
assert.equal(h.writes(), 1)
h.ctx.hasUI = true
h.confirm()
await h.command("auto on")
await h.command("model current")
assert.equal(h.settings.defaultProvider, "example")
assert.equal(h.settings.defaultModel, "model")
assert.equal(h.settings.theme, "dark")
for (const arg of ["status", "", "model", "auto yes", "model current extra"]) await h.command(arg)
h.ctx.model = undefined
await h.command("model current")
assert.equal(h.writes(), 3)
assert.ok(h.notices.some(text => text.includes("Global defaults")))
await h.event("session_tree")
assert.equal(h.enabled(), false)

let release!: (store: any) => void
const racing = harness(true, true, { defaultsStore: () => new Promise(resolve => { release = resolve }) })
const pending = racing.start("new")
while (!release) await new Promise(resolve => setTimeout(resolve, 0))
await racing.event("session_shutdown")
release({ read: () => ({ agentboxAutoDefault: true, agentboxDefaultModel: { provider: "saved", model: "saved" } }) })
await pending
assert.equal(racing.enabled(), false)
assert.deepEqual(racing.selected, [])
const failing = harness(false, true, { defaultsStore: async () => ({ setAuto: async () => { throw Error("write failed") } }) })
await failing.command("auto off")
assert.ok(failing.notices.some(text => text.includes("not confirmed saved")))
const cancelled = harness(false)
cancelled.ctx.ui.confirm = async () => { await cancelled.event("session_shutdown"); return true }
await cancelled.command("auto on")
assert.equal(cancelled.writes(), 0)

// An explicitly saved default survives Pi's ordinary last-selected settings.
for (const available of [true, false]) {
  for (const reason of ["startup", "new", "resume", "reload", "fork"]) {
    const probe = harness(false, available)
    await probe.command("model current")
    Object.assign(probe.settings, { defaultProvider: "other", defaultModel: "temporary" })
    probe.ctx.model = { provider: "other", id: "temporary" }
    await probe.start(reason)
    assert.equal(probe.selected.length, ["startup", "new"].includes(reason) ? 1 : 0)
    await probe.command("status")
    assert.match(probe.notices.at(-1)!, /model example\/model;/)
  }
}
for (const overrides of [
  { env: { PI_WORKFLOW_CHILD: "1" } },
  { env: { PI_WORKFLOW_APPROVAL_VERSION: "1" } },
  ...["--model", "--provider", "--models", "--model=x", "--provider=x", "--models=x"].map(flag => ({ argv: [flag] })),
]) {
  const probe = harness(false, true, overrides)
  probe.settings.agentboxDefaultModel = { provider: "saved", model: "saved" }
  await probe.start("startup")
  assert.deepEqual(probe.selected, [])
}
for (const entries of [[{ type: "message" }], [{ type: "compaction" }], [{ type: "branch_summary" }]]) {
  const probe = harness(false)
  probe.settings.agentboxDefaultModel = { provider: "saved", model: "saved" }
  probe.ctx.sessionManager.getEntries = () => entries
  await probe.start("startup")
  assert.deepEqual(probe.selected, [])
}
for (const saved of [undefined, null, [], {}, { provider: "x" }, { provider: "", model: "x" }]) {
  const probe = harness(false)
  probe.settings.agentboxDefaultModel = saved
  await probe.start("startup")
  assert.deepEqual(probe.selected, [])
}
const unavailable = harness(false)
unavailable.settings.agentboxDefaultModel = { provider: "missing", model: "missing" }
unavailable.ctx.modelRegistry.find = () => undefined
await unavailable.start("startup")
assert.deepEqual(unavailable.selected, [])
assert.match(unavailable.notices.at(-1)!, /unavailable/)
assert.deepEqual(unavailable.settings.agentboxDefaultModel, { provider: "missing", model: "missing" })

// Direct default selection preserves case and slash-containing IDs and never
// changes the active session. Missing models must not overwrite saved settings.
const direct = harness(false)
direct.ctx.mode = "rpc"
await direct.start("resume")
assert.deepEqual(JSON.parse(direct.statuses.get("agentbox-default-model")!), { scope: "global", model: null, thinkingLevel: null, auto: false })
direct.settings.defaultThinkingLevel = "high"
await direct.command("model codex-work/Org/TargetModel")
assert.deepEqual(direct.settings.agentboxDefaultModel, { provider: "codex-work", model: "Org/TargetModel" })
assert.deepEqual(direct.selected, [])
assert.equal(direct.ctx.model.provider, "example")
assert.deepEqual(JSON.parse(direct.statuses.get("agentbox-default-model")!), {
  scope: "global", model: { provider: "codex-work", id: "Org/TargetModel" }, thinkingLevel: "high", auto: false,
})
direct.ctx.modelRegistry.find = () => undefined
await direct.command("model missing/model")
assert.equal(direct.writes(), 1)
await direct.start("resume")
assert.deepEqual(JSON.parse(direct.statuses.get("agentbox-default-model")!).model, { provider: "codex-work", id: "Org/TargetModel" })

for (const thinkingLevel of ["off", "minimal", "low", "medium", "high", "xhigh", "max", undefined, "invalid", 42]) {
  direct.settings.defaultThinkingLevel = thinkingLevel
  await direct.command("status")
  assert.equal(JSON.parse(direct.statuses.get("agentbox-default-model")!).thinkingLevel,
    typeof thinkingLevel === "string" && thinkingLevel !== "invalid" ? thinkingLevel : null)
}

// Saving thinking never changes the live level; last-selected Pi defaults
// cannot overwrite the explicit choice or the metadata shown in Settings.
for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
  const probe = harness(false, false)
  probe.ctx.mode = "rpc"
  await probe.command(`thinking ${level}`)
  assert.equal(probe.settings.defaultThinkingLevel, level)
  assert.equal(probe.settings.agentboxDefaultThinkingLevel, level)
  assert.equal(probe.ctx.thinkingLevel, "medium")
  assert.deepEqual(probe.thinking, [])
  probe.settings.defaultThinkingLevel = "medium"
  await probe.command("status")
  assert.equal(JSON.parse(probe.statuses.get("agentbox-default-model")!).thinkingLevel, level)
  assert.match(probe.notices.at(-1)!, new RegExp(`thinking ${level};`))
  for (const reason of ["resume", "reload", "fork"]) {
    await probe.start(reason)
    assert.deepEqual(probe.thinking, [])
  }
  await probe.start("new")
  assert.equal(probe.ctx.thinkingLevel, level)
}
for (const arg of ["thinking", "thinking invalid", "thinking high extra"]) {
  const probe = harness(false)
  await probe.command(arg)
  assert.equal(probe.writes(), 0)
  assert.match(probe.notices.at(-1)!, /Usage:/)
}
for (const sameModel of [false, true]) {
  const probe = harness(false)
  probe.settings.agentboxDefaultModel = sameModel ? { provider: "example", model: "model" } : { provider: "saved", model: "saved" }
  probe.settings.defaultThinkingLevel = "high" // legacy global default also survives model-switch fallback
  await probe.start("startup")
  assert.equal(probe.selected.length, sameModel ? 0 : 1)
  assert.equal(probe.ctx.thinkingLevel, "high")
}
for (const overrides of [
  { env: { PI_WORKFLOW_CHILD: "1" } },
  { env: { PI_WORKFLOW_APPROVAL_VERSION: "1" } },
  ...["--thinking", "--thinking=low", "--model", "--model=x", "--models=x", "--provider=x"].map(flag => ({ argv: [flag] })),
]) {
  const probe = harness(false, true, overrides)
  probe.settings.agentboxDefaultThinkingLevel = "high"
  await probe.start("startup")
  assert.deepEqual(probe.thinking, [])
  if (overrides.env) {
    await probe.command("thinking high")
    await probe.command("save p/m high off")
    assert.equal(probe.writes(), 0)
  }
}
const explicitThinking = harness(false, true, { argv: ["--thinking=low"] })
explicitThinking.settings.agentboxDefaultModel = { provider: "saved", model: "saved" }
explicitThinking.settings.agentboxDefaultThinkingLevel = "high"
explicitThinking.ctx.thinkingLevel = "low"
await explicitThinking.start("startup")
assert.equal(explicitThinking.selected.length, 1)
assert.equal(explicitThinking.ctx.thinkingLevel, "low")

const failedThinking = harness(false, true, { defaultsStore: async () => ({ setThinking: async () => { throw Error("write failed") } }) })
await failedThinking.command("thinking high")
assert.match(failedThinking.notices.at(-1)!, /not confirmed saved/)

// Combined saves are all-or-nothing, including auto-on confirmation.
for (const auto of ["off", "on"]) {
  const probe = harness(false)
  probe.ctx.mode = "rpc"
  if (auto === "on") {
    const before = { ...probe.settings }
    await probe.command("save codex-work/Org/TargetModel high on")
    assert.deepEqual(probe.settings, before)
    assert.equal(probe.writes(), 0)
    probe.ctx.hasUI = false
    await probe.command("save codex-work/Org/TargetModel high on")
    assert.equal(probe.writes(), 0)
    probe.ctx.hasUI = true
    probe.confirm()
  }
  await probe.command(`save codex-work/Org/TargetModel high ${auto}`)
  assert.equal(probe.writes(), 1)
  assert.deepEqual(probe.settings.agentboxDefaultModel, { provider: "codex-work", model: "Org/TargetModel" })
  assert.equal(probe.settings.agentboxDefaultThinkingLevel, "high")
  assert.equal(probe.settings.agentboxAutoDefault, auto === "on")
  assert.equal(probe.ctx.model.provider, "example")
  assert.equal(probe.ctx.thinkingLevel, "medium")
  assert.equal(probe.enabled(), false)
  assert.deepEqual(JSON.parse(probe.statuses.get("agentbox-default-model")!), {
    scope: "global", model: { provider: "codex-work", id: "Org/TargetModel" }, thinkingLevel: "high", auto: auto === "on",
  })
}
for (const arg of ["save p/m high", "save p/m invalid on", "save p/m high yes", "save p/m high off extra"]) {
  const probe = harness(false)
  await probe.command(arg)
  assert.equal(probe.writes(), 0)
  assert.match(probe.notices.at(-1)!, /Usage:/)
}
const unknownBatch = harness(false)
unknownBatch.ctx.modelRegistry.find = () => undefined
await unknownBatch.command("save missing/model high off")
assert.equal(unknownBatch.writes(), 0)
assert.match(unknownBatch.notices.at(-1)!, /Unknown default model/)
const cancelledBatch = harness(false)
cancelledBatch.ctx.ui.confirm = async () => { await cancelledBatch.event("session_shutdown"); return true }
await cancelledBatch.command("save p/m high on")
assert.equal(cancelledBatch.writes(), 0)
const failedBatch = harness(false, true, { defaultsStore: async () => ({ setDefaults: async () => { throw Error("write failed") } }) })
await failedBatch.command("save p/m high off")
assert.match(failedBatch.notices.at(-1)!, /not confirmed saved/)

// Integration against the installed Pi package; no global user files touched.
if (process.argv[2]) {
  const root = mkdtempSync(join(tmpdir(), "pi-defaults-"))
  try {
    const agentDir = join(root, "agent"), cwd = join(root, "project")
    mkdirSync(join(cwd, ".pi"), { recursive: true })
    writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ agentboxAutoDefault: true }))
    const emptySession = join(root, "empty-session.jsonl")
    writeFileSync(emptySession, "")
    const restored = harness(true)
    restored.settings.agentboxDefaultModel = { provider: "saved", model: "saved" }
    restored.ctx.sessionManager.getSessionFile = () => emptySession
    await restored.start("startup")
    assert.equal(restored.enabled(), false)
    assert.deepEqual(restored.selected, [])
    for (const launchId of ["test-session", "different"]) {
      const seeded = harness(true, true, { env: { PI_RPC_FRESH_SESSION_ID: launchId } })
      seeded.ctx.mode = "rpc"
      seeded.ctx.sessionManager.getSessionFile = () => emptySession
      await seeded.start("startup")
      assert.equal(seeded.enabled(), launchId === "test-session")
    }
    const freshFile = harness(true)
    freshFile.ctx.sessionManager.getSessionFile = () => join(root, "not-yet-written.jsonl")
    await freshFile.start("startup")
    assert.equal(freshFile.enabled(), true)
    const sdk = await import(pathToFileURL(join(process.argv[2], "dist/index.js")).href)
    const load = async () => ({ ...sdk, getAgentDir: () => agentDir })
    const store = await createAgentboxDefaultsStore(cwd, load)
    assert.deepEqual(store.read(), {}) // project value is ignored
    await store.setAuto(true)
    const path = join(agentDir, "settings.json")
    const other = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: false })
    await store.setModel("example", "model-id")
    other.setTheme("light") // stale SDK instance must preserve our fields
    await other.flush()
    assert.deepEqual(store.read(), { agentboxAutoDefault: true, defaultProvider: "example", defaultModel: "model-id", theme: "light",
      agentboxDefaultModel: { provider: "example", model: "model-id" } })
    other.setDefaultModelAndProvider("temporary", "selection")
    await other.flush()
    assert.deepEqual(store.read().agentboxDefaultModel, { provider: "example", model: "model-id" })
    await store.setThinking("high")
    other.setDefaultThinkingLevel("medium")
    other.setTheme("dark")
    await other.flush()
    assert.equal(store.read().agentboxDefaultThinkingLevel, "high")
    assert.equal(store.read().defaultThinkingLevel, "medium")
    assert.deepEqual(store.read().agentboxDefaultModel, { provider: "example", model: "model-id" })
    assert.equal(store.read().theme, "dark")
    await assert.rejects(store.setThinking("invalid" as any))
    await store.setDefaults("combined", "Org/Model", "xhigh", true)
    assert.deepEqual(store.read(), {
      defaultProvider: "combined", defaultModel: "Org/Model", agentboxDefaultModel: { provider: "combined", model: "Org/Model" },
      defaultThinkingLevel: "xhigh", agentboxDefaultThinkingLevel: "xhigh", agentboxAutoDefault: true, theme: "dark",
    })
    await assert.rejects(store.setDefaults("p", "m", "invalid" as any, false))
    await store.setAuto(false)
    assert.equal(store.read().agentboxAutoDefault, false)
    // Exercise actual Jiti SDK import resolution, not only the injected store.
    const envKeys = ["PI_CODING_AGENT_DIR", "PI_WORKFLOW_CHILD", "PI_WORKFLOW_APPROVAL_VERSION"]
    const originalEnv = envKeys.map(key => process.env[key])
    try {
      process.env.PI_CODING_AGENT_DIR = agentDir
      delete process.env.PI_WORKFLOW_CHILD
      delete process.env.PI_WORKFLOW_APPROVAL_VERSION
      const { loadExtensions } = await import(pathToFileURL(join(process.argv[2], "dist/core/extensions/loader.js")).href)
      const loaded = await loadExtensions([new URL("../extensions/pi-policy.ts", import.meta.url).pathname], cwd)
      assert.deepEqual(loaded.errors, [])
      const command = loaded.extensions[0].commands.get("agentbox-defaults")
      assert.ok(command)
      const ctx = harness(false).ctx
      const notifications: string[] = []
      ctx.cwd = cwd
      ctx.ui.notify = (text: string) => notifications.push(text)
      await command.handler("model current", ctx)
      assert.equal(store.read().defaultProvider, "example")
      assert.equal(store.read().defaultModel, "model")
      assert.ok(notifications.some(text => text.includes("Global defaults")), notifications.join("\n"))
    } finally {
      envKeys.forEach((key, index) => {
        if (originalEnv[index] === undefined) delete process.env[key]
        else process.env[key] = originalEnv[index]
      })
    }
    for (const malformed of ["{", "[]", "null"]) {
      writeFileSync(path, malformed)
      assert.throws(() => store.read())
      await assert.rejects(store.setAuto(true))
      await assert.rejects(store.setModel("x", "y"))
      await assert.rejects(store.setThinking("high"))
      await assert.rejects(store.setDefaults("p", "m", "high", false))
      assert.equal(readFileSync(path, "utf8"), malformed)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
}
console.log("pi persistent defaults tests passed")
