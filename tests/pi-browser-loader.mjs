// Actual installed-Pi extension loading and argument-validation compatibility.
// No session_start: this must never read the live managed runtime config.
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

assert(process.argv[2], "Provide the installed pi-monorepo package root")
const piRoot = resolve(process.argv[2])
const temporary = await fs.mkdtemp(join(tmpdir(), "browser-loader-test-"))
Object.assign(process.env, { HOME: temporary, PI_CODING_AGENT_DIR: temporary, PI_OFFLINE: "1" })
try {
  const { loadExtensions } = await import(pathToFileURL(join(piRoot, "dist/core/extensions/loader.js")))
  const { validateToolArguments } = await import(pathToFileURL(join(piRoot, "node_modules/@earendil-works/pi-ai/dist/utils/validation.js")))
  const source = fileURLToPath(new URL("../extensions/pi-browser.ts", import.meta.url))
  const loaded = await loadExtensions([source], temporary)
  assert.deepEqual(loaded.errors, [])
  assert.equal(loaded.extensions.length, 1)
  const extension = loaded.extensions[0]
  const tool = extension.tools.get("browser").definition
  assert(extension.handlers.has("session_start"))
  assert(extension.handlers.has("session_shutdown"))
  for (const parameters of [
    { action: "status" }, { action: "status", identity: "" }, { action: "status", identity: "work" }, { action: "open", url: "https://example.com" },
    { action: "open", identity: "personal", url: "https://example.com/login" },
    { action: "record_start" }, { action: "record_stop", identity: "demo" },
    { action: "record_discard" }, { action: "screenshot", evidence: true },
    { action: "snapshot", identity: "default" }, { action: "screenshot", save: true, identity: "work" },
    { action: "tab_list" }, { action: "tab_new", url: "https://example.org" },
    { action: "tab_switch", tabId: "t2" }, { action: "tab_close", tabId: "t3", identity: "work" },
    { action: "fill", ref: "@e1", text: "--literal-data" },
    { action: "scroll", direction: "down", amount: 250 },
    { action: "pointer", frameId: "00000000-0000-4000-8000-000000000000", x: 100, y: 200 },
    { action: "type", frameId: "00000000-0000-4000-8000-000000000000", text: "--literal 世界" },
    { action: "wheel", frameId: "00000000-0000-4000-8000-000000000000", x: 100, y: 200, deltaX: -50, deltaY: 300 },
    { action: "resize", width: 390, height: 844 },
    { action: "sequence", actions: [{ action: "click", role: "button", name: "Save" }] },
    { action: "run", goal: "Save the name", maxSteps: 4, actions: [{ action: "fill", role: "textbox", name: "Name", text: "Alice" }, { action: "click", role: "button", name: "Save" }] },
  ]) {
    assert.deepEqual(validateToolArguments(tool, { id: "test", name: "browser", arguments: parameters }), parameters)
  }
  for (const parameters of [{ action: "record_start", path: "/tmp/evil.webm" }, { action: "sequence", actions: [{ action: "record_start" }] }, { action: "screenshot", save: "/tmp/evil.jpg" }, { action: "tab_switch", tabId: "--cdp" }, { action: "sequence", actions: [] }, { action: "sequence", actions: Array(17).fill({ action: "wait", milliseconds: 1 }) }, { action: "eval" }, { action: "run", goal: "bad", actions: [{ action: "eval" }] }, { action: "run", maxSteps: 21 }, { action: "status", cdp: "http://localhost" }, { action: "resize", width: 319, height: 844 }, { action: "pointer", frameId: "bad", x: 1, y: 1 }, { action: "wheel", x: 1, y: 1, deltaY: 2001 }]) {
    assert.throws(() => validateToolArguments(tool, { id: "test", name: "browser", arguments: parameters }), /Validation failed/)
  }
  for (const identity of [" ", "\t", "Work", "../work", "--profile", "a".repeat(33)]) {
    assert.throws(() => validateToolArguments(tool, { id: "test", name: "browser", arguments: { action: "status", identity } }), /Validation failed/)
  }
  await assert.rejects(tool.execute("test", { action: "status" }, undefined, undefined, {}), /disabled/)
  loaded.runtime.invalidate()
  console.log("Installed Pi browser extension loader and tool-schema validation passed")
} finally {
  await fs.rm(temporary, { recursive: true, force: true })
}
