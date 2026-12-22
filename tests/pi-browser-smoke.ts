// Real headless acceptance test. Requires working unprivileged Chromium sandbox.
// Never retries with --no-sandbox; run as the agent user in the actual container.
// Uses fixture-only CLI diagnostics. Do not adapt this harness to real accounts/pages.
// node --experimental-strip-types tests/pi-browser-smoke.ts /bin/agent-browser /bin/agentbox-browser-chromium
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { readFile, unlink } from "node:fs/promises"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { BrowserIdentities, BrowserSession } from "../extensions/pi-browser.ts"
import type { BrowserConfig } from "../extensions/pi-browser.ts"
import { snapshotRef, runFixtureBrowser } from "./browser-smoke-helpers.ts"
import { DECISIONS_DEFAULTS } from "../extensions/browser-decisions.ts"

const [executable, chromium] = process.argv.slice(2)
assert(executable?.startsWith("/") && chromium?.startsWith("/"), "Supply absolute CLI and sandboxed Chromium executable paths")
let disallowedRequests = 0
const html = `<!doctype html><meta charset="utf-8"><title>Agentbox browser fixture</title>
<style>#name{position:absolute;left:80px;top:100px;width:220px;height:32px}#save{position:absolute;left:340px;top:100px;width:80px;height:32px}</style>
<label>Name<input id="name"></label><button id="save">Save</button><p id="result">initial</p><p id="cookie"></p><p id="storage"></p>
<p id="viewport"></p><p id="scroll-state"></p><div style="margin-top:300px;width:2200px;height:2200px;background:linear-gradient(#eee,#cdd)">Scrollable fixture</div>
<script>
document.querySelector('#cookie').textContent=document.cookie;
document.querySelector('#storage').textContent='storage '+(localStorage.getItem('fixtureAccount')??'none');
document.querySelector('#save').onclick=()=>{document.querySelector('#result').textContent='saved '+document.querySelector('#name').value;document.cookie='fixture=shared; path=/';localStorage.setItem('fixtureAccount',document.querySelector('#name').value);};
console.log('fixture console message');
const report=()=>{document.querySelector('#viewport').textContent='viewport '+innerWidth+'x'+innerHeight;document.querySelector('#scroll-state').textContent='scroll '+Math.round(scrollX)+' '+Math.round(scrollY)};
addEventListener('resize',report);addEventListener('scroll',report);report();
</script>`
const server = createServer((req, res) => {
  if (req.headers.host?.startsWith("localhost:")) disallowedRequests++
  const identity = req.url?.match(/^\/identity\/(work|personal)$/)?.[1]
  if (identity) res.setHeader("Set-Cookie", `fixture_identity=${identity}; Path=/; SameSite=Lax`)
  res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" })
  res.end(req.url === "/popup-test" ? '<title>Opener</title><a target="_blank" href="/">Open popup</a>' : html)
})
server.listen(0, "127.0.0.1")
await once(server, "listening")
const address = server.address() as { port: number }
const url = `http://127.0.0.1:${address.port}/`
const config: BrowserConfig = { enable: true, delegation: "tabs", allowedDomains: [], maxOutputChars: 16000, commandTimeoutMs: 30000, idleTimeoutMs: 300000 }
const sessions: BrowserSession[] = []
async function make(overrides: Partial<BrowserConfig> = {}, parent?: BrowserSession) {
  const browser = new BrowserSession({ ...config, ...overrides }, randomUUID(), executable, chromium, runFixtureBrowser)
  await browser.initialize(parent?.root)
  sessions.push(browser)
  return browser
}
function text(result: any) { return result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n") }
let phase = "initialize"
function stage(name: string) { phase = name; console.log(`[browser smoke] ${name}`) }
try {
  stage("parent: start and open fixture")
  const parent = await make()
  await parent.execute({ action: "open", url })
  stage("parent: snapshot")
  const snapshot = await parent.execute({ action: "snapshot" })
  stage("parent: fill textbox")
  await parent.execute({ action: "fill", ref: snapshotRef(snapshot, "textbox", "Name"), text: "Alice" })
  stage("parent: refresh snapshot")
  const afterFill = await parent.execute({ action: "snapshot" })
  stage("parent: click Save")
  await parent.execute({ action: "click", ref: snapshotRef(afterFill, "button", "Save") })
  stage("parent: verify saved text")
  assert.match(text(await parent.execute({ action: "get", property: "text" })), /saved Alice/)
  stage("parent: JPEG screenshot")
  const screenshot = await parent.execute({ action: "screenshot", save: true })
  const inline = screenshot.content.find(c => c.type === "image" && c.mimeType === "image/jpeg")
  const savedPath = screenshot.details.artifact?.savedPath
  assert(inline?.data && savedPath && text(screenshot).includes(savedPath))
  assert.deepEqual(await readFile(savedPath), Buffer.from(inline.data, "base64"))
  await unlink(savedPath)
  stage("parent: console capture")
  assert.match(text(await parent.execute({ action: "console" })), /fixture console message/)
  stage("child: attach distinct tab and open fixture")
  const child = await make({}, parent)
  await child.execute({ action: "open", url })
  stage("child: verify shared cookie and independent parent tab")
  assert.notEqual(parent.targetId, child.targetId)
  assert.match(text(await child.execute({ action: "get", property: "text" })), /fixture=shared/)
  assert.match(text(await parent.execute({ action: "get", property: "text" })), /saved Alice/, "child navigation must not move parent tab")
  stage("tabs: same login, independent pages, no access to a delegated tab")
  const list = async (browser: BrowserSession) => JSON.parse(text(await browser.execute({ action: "tab_list" })).split("\n")[1]).tabs
  const original = await list(parent)
  assert.equal(original.length, 1)
  await parent.execute({ action: "tab_new", url })
  assert.equal((await list(child)).length, 1)
  assert.match(text(await parent.execute({ action: "get", property: "text" })), /fixture=shared/)
  const created = (await list(parent)).find((tab: any) => tab.active)
  assert.notEqual(created.tabId, original[0].tabId)
  await parent.execute({ action: "tab_switch", tabId: original[0].tabId })
  assert.match(text(await parent.execute({ action: "get", property: "text" })), /saved Alice/)
  await parent.execute({ action: "tab_close", tabId: created.tabId })
  stage("child: shut down without closing parent")
  await child.shutdown()
  assert.match(text(await parent.execute({ action: "get", property: "text" })), /saved Alice/)
  stage("phase2: main-tab preview and explicit human takeover")
  parent.liveControl = true // Fixture calls the same private handler; HTTP/fd auth is tested separately.
  const principal = "a".repeat(64)
  const control = (operation: string, payload = {}) => parent.control(operation, payload, principal, AbortSignal.timeout(10000))
  const controlChild = await make({}, parent)
  await controlChild.execute({ action: "open", url })
  const status = await control("status")
  assert.equal(status.ready, true)
  const lease = await control("acquire", { browserSessionId: parent.session })
  for (const agent of [parent, controlChild]) await assert.rejects(agent.execute({ action: "snapshot" }), { code: "browser_control_held" })
  const tabInput = async (request: any) => {
    const frame = await control("frame")
    const payload = { browserSessionId: parent.session, leaseId: lease.leaseId, frameId: frame.frameId, request }
    assert.equal((await control("input", payload)).accepted, true)
    await assert.rejects(control("input", payload), { code: "browser_frame_stale" })
  }
  await tabInput({ action: "tab_new" })
  const opened = (await control("frame")).tabs
  assert.equal(opened.length, 2)
  await tabInput({ action: "tab_switch", tabId: original[0].tabId })
  await tabInput({ action: "tab_close", tabId: opened.find((tab: any) => tab.active).tabId })
  for (const [action, role, name, textValue] of [["fill", "textbox", "Name", "Human"], ["click", "button", "Save", undefined]]) {
    const frame = await control("frame")
    assert.equal(frame.mimeType, "image/jpeg")
    assert.equal(Buffer.from(frame.data, "base64")[0], 0xff)
    const ref = frame.refs.find((r: any) => r.role === role && r.name === name)?.ref
    assert(ref, `missing ${role} ${name} in preview`)
    const payload = { browserSessionId: parent.session, leaseId: lease.leaseId, frameId: frame.frameId,
      request: { action, ref, ...(textValue ? { text: textValue } : {}) } }
    assert.equal((await control("input", payload)).accepted, true)
    await assert.rejects(control("input", payload), { code: "browser_frame_stale" })
  }
  await control("release", { browserSessionId: parent.session, leaseId: lease.leaseId })
  assert.match(text(await parent.execute({ action: "get", property: "text" })), /saved Human/)
  await controlChild.execute({ action: "snapshot" })
  await controlChild.shutdown()
  // Keep the main tab visible for screenshot-based direct-input acceptance.
  stage("phase2: coordinate click, focused text, and keyboard editing")
  const directLease = await control("acquire", { browserSessionId: parent.session })
  const direct = async (request: any) => {
    stage(`phase2 direct: ${request.action}`)
    const frame = await control("frame")
    assert.equal((await control("input", { browserSessionId: parent.session, leaseId: directLease.leaseId, frameId: frame.frameId, request })).accepted, true)
  }
  await direct({ action: "pointer", x: 180, y: 116 })
  await direct({ action: "press", key: "Control+a" })
  await direct({ action: "type", text: "--config /literal '世界'x" })
  await direct({ action: "press", key: "Backspace" })
  await direct({ action: "pointer", x: 380, y: 116 })
  await direct({ action: "resize", width: 390, height: 844 })
  const phoneFrame = await control("frame")
  assert.equal(phoneFrame.width, 390); assert.equal(phoneFrame.height, 844)
  assert.equal(phoneFrame.url, url)
  await direct({ action: "wheel", x: 150, y: 300, deltaX: 120, deltaY: 300 })
  await control("frame") // Let the composited scroll frame settle before checking the fixture text.
  await control("release", { browserSessionId: parent.session, leaseId: directLease.leaseId })
  const phoneText = text(await parent.execute({ action: "get", property: "text" }))
  assert(phoneText.includes("saved --config /literal '世界'"))
  assert(phoneText.includes("viewport 390x844")); assert.match(phoneText, /scroll [1-9][0-9]* [1-9][0-9]*/)
  const desktopLease = await control("acquire", { browserSessionId: parent.session })
  const beforeDesktop = await control("frame")
  await control("input", { browserSessionId: parent.session, leaseId: desktopLease.leaseId, frameId: beforeDesktop.frameId, request: { action: "resize", width: 1920, height: 1080 } })
  const desktopFrame = await control("frame")
  assert.equal(desktopFrame.width, 1920); assert.equal(desktopFrame.height, 1080)
  assert.equal(desktopFrame.url, url)
  await control("release", { browserSessionId: parent.session, leaseId: desktopLease.leaseId })
  assert(text(await parent.execute({ action: "get", property: "text" })).includes("viewport 1920x1080"))
  stage("agent visual tools: desktop resize and coordinate focus")
  const frame = (result: any) => {
    assert.equal(result.content[1].type, "image")
    assert(result.content[0].text.includes(result.details.frame.frameId))
    return result.details.frame
  }
  const desktop = frame(await parent.execute({ action: "resize", width: 1280, height: 720 }))
  assert.equal(desktop.width, 1280); assert.equal(desktop.height, 720)
  await parent.execute({ action: "open", url })
  const visible = frame(await parent.execute({ action: "screenshot" }))
  await parent.execute({ action: "pointer", frameId: visible.frameId, x: 180, y: 116 })
  await parent.execute({ action: "press", key: "Control+a" })
  const selected = frame(await parent.execute({ action: "screenshot" }))
  stage("agent visual tools: literal typing and coordinate save")
  const typed = frame(await parent.execute({ action: "type", frameId: selected.frameId, text: "--config /agent '世界'" }))
  const saved = frame(await parent.execute({ action: "pointer", frameId: typed.frameId, x: 380, y: 116 }))
  assert(text(await parent.execute({ action: "get", property: "text" })).includes("saved --config /agent '世界'"))
  await assert.rejects(parent.execute({ action: "pointer", frameId: typed.frameId, x: 380, y: 116 }), { code: "browser_frame_stale" })
  stage("agent visual tools: diagonal wheel and phone viewport")
  frame(await parent.execute({ action: "wheel", frameId: saved.frameId, x: 150, y: 300, deltaX: 120, deltaY: 300 }))
  await parent.execute({ action: "screenshot" }) // Composite scroll before inspecting fixture state.
  assert.match(text(await parent.execute({ action: "get", property: "text" })), /scroll [1-9][0-9]* [1-9][0-9]*/)
  const agentPhone = frame(await parent.execute({ action: "resize", width: 390, height: 844 }))
  assert.equal(agentPhone.width, 390); assert.equal(agentPhone.height, 844)
  assert(text(await parent.execute({ action: "get", property: "text" })).includes("viewport 390x844"))
  stage("agent visual tools: return preview to desktop")
  frame(await parent.execute({ action: "resize", width: 1280, height: 720 }))
  await parent.disconnectControl()
  stage("ordered sequence: fill and save in one call without Decisions")
  const sequence = await parent.runSequence({ action: "sequence", actions: [
    { action: "fill", role: "textbox", name: "Name", text: "Sequence" }, { action: "click", role: "button", name: "Save" },
  ] }, async () => true, () => true)
  assert.equal(sequence.details.sequence.reason, "done")
  assert.equal(sequence.details.sequence.completed, 2)
  assert.match(text(sequence), /saved Sequence/)
  stage("named identities: simultaneous same-domain cookies and localStorage")
  parent.liveControl = true
  const identities = new BrowserIdentities(parent)
  const work = identities.select("work", true), personal = identities.select("personal", true)
  sessions.push(work, personal)
  for (const identity of [work, personal]) {
    await identity.execute({ action: "open", url: `${url}identity/${identity.identity}` })
    assert.equal(identity.shared, false)
    const initial = text(await identity.execute({ action: "get", property: "text" }))
    assert(initial.includes(`fixture_identity=${identity.identity}`))
    assert(!initial.includes("fixture=shared"), "new identity must not inherit the default login cookie")
    assert(initial.includes("storage none"), "new identity must not inherit default localStorage")
    const form = await identity.execute({ action: "snapshot" })
    await identity.execute({ action: "fill", ref: snapshotRef(form, "textbox", "Name"), text: identity.identity })
    const filled = await identity.execute({ action: "snapshot" })
    await identity.execute({ action: "click", ref: snapshotRef(filled, "button", "Save") })
  }
  for (const identity of [work, personal, work]) {
    await identity.execute({ action: "open", url })
    const account = text(await identity.execute({ action: "get", property: "text" }))
    assert(account.includes(`fixture_identity=${identity.identity}`))
    assert(account.includes(`storage ${identity.identity}`))
    const status = await identities.control("status", { identity: identity.identity }, principal, AbortSignal.timeout(10000))
    assert.equal(status.identity, identity.identity); assert.equal(status.browserSessionId, identity.session)
    const preview = await identities.control("frame", { identity: identity.identity }, principal, AbortSignal.timeout(10000))
    assert.equal(preview.identity, identity.identity); assert.equal(preview.mimeType, "image/jpeg")
  }
  await parent.execute({ action: "open", url })
  assert(!text(await parent.execute({ action: "get", property: "text" })).includes("fixture_identity="))
  stage("named identities: close resets only one identity")
  await work.execute({ action: "close" })
  await work.execute({ action: "open", url })
  const reset = text(await work.execute({ action: "get", property: "text" }))
  assert(!reset.includes("fixture_identity=")); assert(reset.includes("storage none"))
  assert(text(await personal.execute({ action: "get", property: "text" })).includes("storage personal"))
  await work.shutdown(); await personal.shutdown()
  await parent.disconnectControl()
  if (process.argv.includes("--check-idle-expiry")) {
    stage("named identities: configured idle timeout applies independently")
    const idlePrimary = await make({ delegation: "isolated", idleTimeoutMs: 10_000 })
    const idleIdentities = new BrowserIdentities(idlePrimary)
    try {
      const inactive = idleIdentities.select("work", true), active = idleIdentities.select("personal", true)
      await inactive.execute({ action: "open", url: `${url}identity/work` })
      await active.execute({ action: "open", url: `${url}identity/personal` })
      for (let i = 0; i < 5; i++) {
        await delay(2500)
        assert.match(text(await active.execute({ action: "get", property: "text" })), /fixture_identity=personal/)
      }
      await assert.rejects(inactive.execute({ action: "get", property: "text" }), /Browser daemon expired/)
      await inactive.execute({ action: "close" })
      await inactive.execute({ action: "open", url })
      assert.doesNotMatch(text(await inactive.execute({ action: "get", property: "text" })), /fixture_identity=/)
    } finally { await idleIdentities.shutdown() }
  }
  stage("bounded Decisions: real snapshots and actions with an offline chooser (no OpenAI request)")
  const decisions = await make({ decisions: { ...DECISIONS_DEFAULTS, enable: true } })
  await decisions.execute({ action: "open", url })
  let step = 0, approved = 0
  const boundedRun = await decisions.runPlan({ action: "run", goal: "Save the name Decisions", maxSteps: 3,
    actions: [{ action: "fill", role: "textbox", name: "Name", text: "Decisions" }, { action: "click", role: "button", name: "Save" }] },
    async (_goal, observation, candidates) => {
      assert.equal(observation.url, url)
      assert.equal(candidates.length, 2)
      if (step === 2) assert.match(observation.snapshot, /saved Decisions/)
      return { choice: ["fill_1", "click_2", "done"][step++], confidence: 1 }
    }, async () => { approved++; return true }, () => true)
  assert.equal(boundedRun.details.decisions.reason, "done")
  assert.equal(approved, 2)
  assert.match(text(await decisions.execute({ action: "get", property: "text" })), /saved Decisions/)
  await decisions.shutdown()
  stage("unrelated conversation: verify cookie isolation")
  const unrelated = await make()
  await unrelated.execute({ action: "open", url })
  assert(!text(await unrelated.execute({ action: "get", property: "text" })).includes("fixture=shared"))
  stage("tabs: site-created popup in an isolated browser")
  const isolated = await make({ delegation: "isolated" })
  await isolated.execute({ action: "open", url: `${url}popup-test` })
  const opener = (await list(isolated))[0]
  const popupPage = await isolated.execute({ action: "snapshot" })
  await isolated.execute({ action: "click", ref: snapshotRef(popupPage, "link", "Open popup") })
  let popup
  for (let attempt = 0; attempt < 20 && !popup; attempt++) {
    await delay(100)
    popup = (await list(isolated)).find((tab: any) => tab.tabId !== opener.tabId)
  }
  assert(popup, "popup should be discoverable")
  await isolated.execute({ action: "tab_switch", tabId: popup.tabId })
  assert.match(text(await isolated.execute({ action: "get", property: "title" })), /Agentbox browser fixture/)
  await isolated.execute({ action: "tab_close", tabId: popup.tabId })
  assert.match(text(await isolated.execute({ action: "get", property: "title" })), /Opener/)
  await isolated.shutdown()
  stage("allowlist: start isolated browser and open allowed fixture")
  const restricted = await make({ allowedDomains: ["127.0.0.1"] })
  await restricted.execute({ action: "open", url })
  assert.equal(restricted.shared, false)
  stage("allowlist: expect forbidden navigation to fail")
  await assert.rejects(restricted.execute({ action: "open", url: `http://localhost:${address.port}/forbidden` }), /Domain 'localhost' is not in the allowed domains list/)
  assert.equal(disallowedRequests, 0)
} catch (error) {
  console.error(`[browser smoke] FAILED during ${phase}`)
  throw error
} finally {
  console.log("[browser smoke] cleanup")
  let cleanupFailed = false
  for (const session of sessions.reverse()) await session.shutdown().catch(e => { cleanupFailed = true; console.error("cleanup:", e.message) })
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  assert(!cleanupFailed, "Browser cleanup must succeed")
}
console.log("Real browser form/screenshot/console, agent visual input/resolution, shared-tab login, named identity cookie/storage isolation, human preview/takeover, conversation isolation, and allowlist smoke passed")
