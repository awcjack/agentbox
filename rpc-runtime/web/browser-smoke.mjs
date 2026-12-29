// Optional: PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs node web/browser-smoke.mjs
// Real browser + fake same-origin HTTP/SSE. No backend process, credentials, or LLM.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdir, readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeFolder } from "./sidebar.mjs";

const serveOnly = process.argv.includes("--serve");
const responsiveOnly = process.argv.includes("--responsive");
const recoveryOnly = process.argv.includes("--recovery");
const tabsOnly = process.argv.includes("--tabs");
const cacheOnly = process.argv.includes("--cache");
const models = [
  { provider: "fixture", id: "pi-fast", name: "Pi Fast", input: ["text", "image"] },
  { provider: "fixture", id: "pi-reasoning", name: "Pi Reasoning", input: ["text", "image"] },
];
const sessions = new Map(), saved = new Map(), archived = new Set(), calls = [], serverErrors = [];
const serverFolders = new Map(), activity = new Map();
let idleTimeoutMs = null, hiddenServers = [];
const downloadBytes = Buffer.from([0x00, 0xff, 0x7f, 0x0a, 0x22, 0x80, 0x41]);
const downloadPath = "/workspace/project/artifacts/smoke result.bin";
const availableThinking = (session) => session.model?.id === "pi-reasoning" ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"] : ["off"];
const entryIds = new WeakMap();
function conversationSnapshot(session) {
  let parentId = null;
  const messages = session.messages.map((message) => {
    if (!entryIds.has(message)) entryIds.set(message, randomUUID());
    const entry = { entryId: entryIds.get(message), parentId, message };
    parentId = entry.entryId; return entry;
  });
  return { nativeSessionId: session.nativeSessionId, leafId: parentId, messages };
}
let tick = Date.now(), directoryBrowseCalls = 0;
const json = (response, status, value) => { response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); response.end(JSON.stringify(value)); };
const meta = (session) => ({ contextWindowAllowed: true, defaultModel: { scope: "global", model: session.defaultModel || models[1], thinkingLevel: session.defaultThinking || "high", ...(session.legacyDefaults ? {} : { auto: session.defaultAuto ?? false }) }, id: session.id, name: session.name, nativeSessionId: session.nativeSessionId, folder: serverFolders.get(session.nativeSessionId), conversationReplacing: Boolean(session.conversationReplacing), profile: "default", cwd: "/workspace/project", status: "running", activity: session.pendingUi.some((item) => ["confirm", "select"].includes(item.method)) ? "waiting_action" : session.pendingUi.length ? "waiting_reply" : session.streaming ? "running" : "idle", latestEventId: session.cursor, settledEventId: session.settledEventId ?? null, fastMode: session.fastMode === undefined ? { available: true, enabled: false } : session.fastMode, autoMode: session.autoMode === undefined ? { available: true, enabled: false } : session.autoMode, pendingUi: session.pendingUi, createdAt: session.modifiedAt, lastActivityAt: session.modifiedAt });
function emit(session, event) {
  const frame = `id: ${++session.cursor}\nevent: pi\ndata: ${JSON.stringify(event)}\n\n`;
  session.events.push({ id: session.cursor, frame });
  if (event.type === "agent_settled") session.settledEventId = session.cursor;
  for (const response of session.clients) response.write(frame);
}
function complete(session, message) {
  session.messages.push(message);
  emit(session, { type: "message_end", message });
}
function update(session, delta) {
  emit(session, { type: "message_update", assistantMessageEvent: delta });
}
function requestUi(session, request) {
  const entry = { type: "extension_ui_request", id: randomUUID(), ...request };
  session.pendingUi.push(entry); emit(session, entry); return entry.id;
}
function resolveUi(session, id, event = "extension_ui_resolved") {
  session.pendingUi = session.pendingUi.filter((request) => request.id !== id);
  emit(session, { type: "supervisor", event, id });
}
function disconnect(session, reset = false) {
  for (const response of session.clients) {
    if (reset) response.write('event: reset\ndata: {"oldestEventId":1}\n\n');
    response.end();
  }
}
const smokeAssetType = (file) => file.endsWith(".mjs") || file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".svg") ? "image/svg+xml" : file.endsWith(".html") ? "text/html" : null;
const smokeDeny = new Set(["README.md", "browser-smoke.mjs", "MERMAID.LICENSE.txt", "MERMAID.VENDOR.txt"]);
const smokeFiles = (await readdir(new URL(".", import.meta.url))).filter((file) => smokeAssetType(file) && !smokeDeny.has(file) && !file.endsWith(".test.mjs") && !file.endsWith(".md"));
const staticFiles = new Map([["/", ["index.html", "text/html"]], ...smokeFiles.filter((file) => file !== "index.html").map((file) => [`/${file}`, [file, smokeAssetType(file)]])]);
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://fixture.invalid");
    if (staticFiles.has(url.pathname)) {
      const [file, type] = staticFiles.get(url.pathname);
      response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-src blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" });
      response.end(await readFile(new URL(file, import.meta.url))); return;
    }
    if (request.headers.authorization !== "Bearer smoke-token") return json(response, 401, { error: { code: "unauthorized", message: "Invalid smoke token" } });
    let body;
    if (["POST", "PUT", "DELETE"].includes(request.method) && request.headers["content-type"]?.includes("application/json")) {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString() || "null");
    }
    if (url.pathname === "/v1/profiles") return json(response, 200, { profiles: ["default"] });
    if (url.pathname === "/v1/folders") {
      // Root listing feeds Projects cwd labels; only path browsing counts as directory UI use.
      if (!url.searchParams.has("path")) return json(response, 200, { roots: [{ profile: "default", path: "/workspace" }] });
      directoryBrowseCalls++;
      const path = url.searchParams.get("path");
      return json(response, 200, { path, root: "/workspace", parent: path === "/workspace" ? null : "/workspace", directories: path === "/workspace" ? [{ name: "project", path: "/workspace/project" }] : [] });
    }
    if (url.pathname === "/v1/session-folders") {
      if (request.method === "GET") return json(response, 200, { folders: [...serverFolders].map(([id, folder]) => ({ id, folder })) });
      if (request.method === "DELETE") {
        const folder = normalizeFolder(body?.folder);
        assert.ok(folder, "delete folder requires a non-empty label");
        const ungrouped = [];
        for (const [id, assigned] of [...serverFolders]) {
          if (assigned === folder || assigned.startsWith(`${folder}/`)) {
            serverFolders.set(id, "");
            ungrouped.push({ id, folder: "" });
          }
        }
        return json(response, 200, { folder, ungrouped });
      }
      assert.equal(request.method, "PUT");
      if (!saved.has(body.id)) return json(response, 404, { error: { code: "session_not_found", message: "Session not found" } });
      if (!body.importOnly || !serverFolders.has(body.id)) serverFolders.set(body.id, body.folder);
      return json(response, 200, { id: body.id, folder: serverFolders.get(body.id) });
    }
    if (url.pathname === "/v1/browser/settings") {
      if (request.method === "PUT") idleTimeoutMs = body.idleTimeoutMs;
      return json(response, 200, { idleTimeoutMs, managedIdleTimeoutMs: 300000, canWrite: true });
    }
    if (url.pathname === "/v1/project-mcp") {
      if (request.method === "PUT") hiddenServers = body.hidden;
      return json(response, 200, { servers: ["fixture-docs", "fixture-search"], hidden: hiddenServers });
    }
    const mark = /^\/v1\/history\/([^/]+)\/(open|pin)$/.exec(url.pathname);
    if (mark && request.method === "POST") {
      const [, id, action] = mark;
      if (!saved.has(id)) return json(response, 404, { error: { code: "session_not_found", message: "Session not found" } });
      const value = activity.get(id) || { pinned: false, lastOpenedAt: null };
      if (action === "pin") value.pinned = body.pinned;
      else value.lastOpenedAt = new Date().toISOString();
      activity.set(id, value);
      return json(response, 200, value);
    }
    if (url.pathname === "/v1/history" || url.pathname === "/v1/sync") {
      // The fixture always supplies a complete checkpoint, including archived rows.
      const sync = url.pathname === "/v1/sync";
      const rows = [...saved.values()].filter(({ nativeSessionId }) => sync || url.searchParams.get("includeArchived") === "true" || !archived.has(nativeSessionId));
      return json(response, 200, {
        ...(sync ? { reset: true, cursor: randomUUID(), deleted: [] } : {}),
        sessions: rows.map(({ nativeSessionId: id, name, modifiedAt }) => ({
          id, name, profile: "default", cwd: "/workspace/project", modifiedAt, archived: archived.has(id), pinned: false, ...activity.get(id),
        })),
      });
    }
    if (url.pathname === "/v1/sessions") {
      if (request.method === "GET") return json(response, 200, { sessions: [...sessions.values()].map(meta) });
      calls.push({ method: "POST", path: url.pathname, body });
      const previous = saved.get(body.resume);
      const session = { id: randomUUID(), nativeSessionId: body.resume || randomUUID(), name: previous?.name || body.name || "Untitled session", modifiedAt: new Date().toISOString(), cursor: 0, pendingUi: [], messages: structuredClone(previous?.messages || []), events: [], clients: new Set(), model: models[0], streaming: false, queued: [], subscriptions: 0 };
      session.holdInitialSnapshot = !body.resume && session.name.includes("[slow snapshot]");
      sessions.set(session.id, session); saved.set(session.nativeSessionId, session);
      if (body.folder !== undefined) serverFolders.set(session.nativeSessionId, normalizeFolder(body.folder));
      return json(response, 201, { session: meta(session) });
    }
    const purge = /^\/v1\/history\/([^/]+)\/permanent$/.exec(url.pathname);
    if (purge && request.method === "DELETE") {
      const id = purge[1];
      assert.equal(request.headers["x-pi-session-id"], id);
      assert.ok(archived.has(id) && !activity.get(id)?.pinned);
      saved.delete(id); archived.delete(id); activity.delete(id); serverFolders.delete(id);
      response.writeHead(204); response.end(); return;
    }
    const historical = /^\/v1\/history\/([^/]+)$/.exec(url.pathname);
    if (historical && request.method === "DELETE") {
      assert.ok(saved.has(historical[1]));
      calls.push({ method: "DELETE", path: url.pathname });
      archived.add(historical[1]);
      response.writeHead(204); response.end(); return;
    }
    const match = /^\/v1\/sessions\/([^/]+)(?:\/(rpc|ui|events|conversation|export|usage|auto|downloads|browser))?$/.exec(url.pathname);
    const session = match && sessions.get(match[1]);
    if (!session) return json(response, 404, { error: { code: "session_not_found", message: "Session not found" } });
    if (match[2] === "browser") {
      assert.equal(request.method, "GET", "the fixture never controls a managed browser");
      assert.equal(request.headers["x-pi-session-id"], session.nativeSessionId);
      return json(response, 200, { version: 1, nativeSessionId: session.nativeSessionId, browserSessionId: "fixture-browser", available: true, ready: false,
        permissions: { view: true, control: false }, capabilities: { liveView: true }, control: { mode: "agent" } });
    }
    if (match[2] === "downloads") {
      assert.equal(request.method, "POST");
      const previewFixtures = {
        "/workspace/project/preview.md": ["preview.md", Buffer.from("# Preview heading\n\nSafe **Markdown**.")],
        "/workspace/project/preview.html": ["preview.html", Buffer.from('<script>window.previewExecuted = true</script><h1>Source only</h1>')],
        "/workspace/project/preview.png": ["preview.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=", "base64")],
      };
      assert.deepEqual(Object.keys(body), ["path"]);
      assert.ok(body.path === downloadPath || previewFixtures[body.path], "download sends only a literal workspace path");
      assert.equal(request.headers["x-pi-session-id"], session.nativeSessionId, "download carries the current native session ID");
      calls.push({ id: session.id, download: body });
      if (session.failDownload) return json(response, 503, { error: { code: "fixture_failure", message: "Fixture download failed." } });
      if (session.holdDownload) await new Promise((resolve) => { session.releaseDownload = resolve; });
      const [filename, bytes] = previewFixtures[body.path] || ["smoke result.bin", downloadBytes];
      return json(response, 200, { nativeSessionId: session.nativeSessionId, filename, mimeType: "application/octet-stream", data: bytes.toString("base64") });
    }
    if (match[2] === "usage") {
      if (request.headers["x-pi-session-id"] !== session.nativeSessionId) return json(response, 409, { error: { code: "conversation_stale" } });
      const total = { input: 900, output: 75, cacheRead: 25, cacheWrite: 0, totalTokens: 1000, cost: 0.04 };
      return json(response, 200, { nativeSessionId: session.nativeSessionId, main: total, total, models: [{ model: "fixture/model", ...total }], children: [], incomplete: false });
    }
    if (match[2] === "export") {
      const snapshot = conversationSnapshot(session);
      return json(response, 200, { format: "agentbox-conversation", version: 1,
        nativeSessionId: snapshot.nativeSessionId, leafId: snapshot.leafId,
        entries: snapshot.messages.map(({ entryId, parentId, message }) => ({ id: entryId, parentId, type: "message", message })) });
    }
    if (match[2] === "conversation") {
      const snapshot = conversationSnapshot(session);
      calls.push({ id: session.id, conversation: request.method, body });
      if (request.method === "GET") return json(response, 200, snapshot);
      assert.equal(request.method, "POST");
      assert.deepEqual(Object.keys(body).sort(), ["action", "entryId", "expectedLeafId", "expectedNativeSessionId"]);
      if (body.expectedNativeSessionId !== snapshot.nativeSessionId || body.expectedLeafId !== snapshot.leafId) return json(response, 409, { error: { code: "conversation_stale", message: "Conversation changed; refresh before trying again." } });
      if (session.streaming || session.queued.length || session.pendingUi.length || session.conversationReplacing) return json(response, 409, { error: { code: "conversation_locked", message: "Conversation is busy." } });
      if (session.failConversation) return json(response, 503, { error: { code: "fixture_failure", message: "Fixture replacement failed." } });
      const index = snapshot.messages.findIndex((entry) => entry.entryId === body.entryId && entry.message.role === (body.action === "fork" ? "assistant" : "user"));
      assert.ok(index >= 0); assert.ok(["fork", "revert"].includes(body.action));
      const content = snapshot.messages[index].message.content;
      const draft = body.action === "fork" ? { text: "", images: [] } : { text: typeof content === "string" ? content : content.filter((block) => block.type === "text").map((block) => block.text).join("\n"), images: typeof content === "string" ? [] : content.filter((block) => block.type === "image") };
      if (session.holdConversation) await new Promise((resolve) => { session.releaseConversation = resolve; });
      let destination;
      if (body.action === "fork") {
        destination = { ...session, id: randomUUID(), nativeSessionId: randomUUID(), name: `${session.name} fork`, cursor: 0, events: [], clients: new Set(), subscriptions: 0, messages: structuredClone(session.messages.slice(0, index + 1)), pendingUi: [], queued: [], holdConversation: false, releaseConversation: null };
        sessions.set(destination.id, destination);
      } else {
        session.conversationReplacing = true;
        emit(session, { type: "supervisor", event: "conversation_replacing" });
        emit(session, { type: "supervisor", event: "conversation_source_exited" });
        disconnect(session);
        await new Promise((resolve) => { session.finishReplacement = resolve; });
        saved.set(session.nativeSessionId, { ...session, messages: structuredClone(session.messages) });
        session.nativeSessionId = randomUUID(); session.messages = session.messages.slice(0, index);
        session.events = []; session.conversationReplacing = false;
        emit(session, { type: "supervisor", event: "conversation_changed", nativeSessionId: session.nativeSessionId });
        destination = session;
      }
      saved.set(destination.nativeSessionId, destination);
      return json(response, 200, { session: meta(destination), draft });
    }
    if (request.method === "POST" && (match[2] === "auto" || match[2] === "ui" || (match[2] === "rpc" && !["get_state", "get_messages", "get_available_models", "get_commands", "get_available_thinking_levels"].includes(body.type)))) {
      assert.equal(request.headers["x-pi-session-id"], session.nativeSessionId, "web writes carry the current native session ID");
    }
    if (match[2] === "auto" && request.method === "POST") {
      assert.deepEqual(Object.keys(body), ["enabled"]); assert.equal(typeof body.enabled, "boolean");
      calls.push({ id: session.id, auto: body });
      session.autoMode = { available: true, enabled: body.enabled };
      emit(session, { type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-auto", statusText: JSON.stringify(session.autoMode) });
      return json(response, 200, { autoMode: session.autoMode });
    }
    if (request.method === "DELETE") {
      calls.push({ id: session.id, method: "DELETE" });
      archived.add(session.nativeSessionId);
      disconnect(session); sessions.delete(session.id);
      response.writeHead(204); response.end(); return;
    }
    if (!match[2]) { calls.push({ id: session.id, method: "GET" }); return json(response, 200, { session: meta(session) }); }
    if (match[2] === "events") {
      session.subscriptions++;
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" }); response.flushHeaders();
      response.write(": connected\n\n");
      const after = Number(url.searchParams.get("after") || 0), oldest = session.events[0]?.id ?? session.cursor + 1;
      if (after < oldest - 1 || after > session.cursor) response.write(`event: reset\ndata: ${JSON.stringify({ oldestEventId: oldest })}\n\n`);
      for (const event of session.events) if (event.id > Number(url.searchParams.get("after") || 0)) response.write(event.frame);
      session.clients.add(response); response.on("close", () => session.clients.delete(response)); return;
    }
    if (match[2] === "ui") {
      if (session.expireUiOnReply === body.id) session.pendingUi = session.pendingUi.filter((request) => request.id !== body.id);
      const pending = session.pendingUi.find((request) => request.id === body.id);
      calls.push({ id: session.id, ui: body });
      if (!pending) return json(response, 404, { error: { code: "ui_request_not_found", message: "pending extension UI request not found" } });
      if (pending.title === "Enable auto by default?") {
        if (body.confirmed) Object.assign(session, session.pendingDefaults);
        delete session.pendingDefaults;
      }
      resolveUi(session, body.id);
      if (pending?.method === "select" && body.value === "2. Other (type an answer)") requestUi(session, { method: "input", title: pending.title, placeholder: "Type your answer" });
      return json(response, 202, { accepted: true });
    }
    calls.push({ id: session.id, command: body });
    let data;
    if (body.type === "get_state") data = { sessionId: session.nativeSessionId, sessionName: session.name, model: { ...session.model, contextWindow: session.windowTokens || 272000 }, contextLimits: session.contextLimits, thinkingLevel: session.thinkingLevel || "off", isStreaming: session.streaming, pendingMessageCount: session.queued.length };
    else if (body.type === "get_messages") {
      if (session.holdInitialSnapshot && !session.initialSnapshotResponse) {
        session.initialSnapshotResponse = response;
        await new Promise((resolve) => { session.releaseSnapshot = resolve; });
      }
      data = { messages: session.messages };
    }
    else if (body.type === "get_available_models") {
      if (session.modelFailures > 0) {
        session.modelFailures--;
        return json(response, 503, { error: { code: "unavailable", message: "Transient catalog read failure" } });
      }
      data = { models: session.catalog || models };
    }
    else if (body.type === "get_commands") data = { commands: [...(session.noSubagents ? [] : [{ name: "agentbox-subagents", description: "Session concurrency" }]), ...(session.noDefaults ? [] : [{ name: "agentbox-defaults", description: "Persistent defaults" }]), { name: "fast", description: "OpenAI fast mode" }, { name: "auto", description: "Toggle session auto mode" }, { name: "skill:commit", description: "Commit and push changes" }, { name: "review", description: "Review changes" }] };
    else if (body.type === "get_available_thinking_levels") {
      if (session.denyThinking) return json(response, 403, { error: { code: "command_forbidden", message: "Thinking discovery is forbidden" } });
      data = { levels: availableThinking(session) };
      if (session.holdThinking) {
        session.holdThinking = false;
        await new Promise((resolve) => { session.releaseThinking = resolve; });
      }
    }
    else if (body.type === "set_session_name") session.name = body.name;
    else if (body.type === "set_model") {
      session.model = models.find((model) => model.id === body.modelId); data = session.model;
      if (!availableThinking(session).includes(session.thinkingLevel)) session.thinkingLevel = "off";
    }
    else if (body.type === "set_context_window") {
      assert.equal(request.headers["x-pi-session-id"], session.nativeSessionId);
      assert.equal(body.provider, session.model.provider);
      assert.equal(body.modelId, session.model.id);
      session.windowTokens = body.tokens;
    }
    else if (body.type === "set_thinking_level") {
      assert.ok(availableThinking(session).includes(body.level), "only supported levels are sent");
      if (session.rejectThinking) return json(response, 200, { type: "response", command: body.type, success: false, error: "Fixture thinking rejection" });
      session.thinkingLevel = body.level;
    }
    else if (body.type === "abort") { session.streaming = false; emit(session, { type: "agent_end" }); }
    else if (body.type === "prompt") {
      if (/^\/fast (on|off)$/.test(body.message)) {
        assert.equal(request.headers["x-pi-session-id"], session.nativeSessionId, "fast settings retain native identity");
        assert.deepEqual(Object.keys(body).sort(), ["message", "type"], "fast settings exclude draft/images/queue behavior");
        if (session.holdFast) await new Promise((resolve) => { session.releaseFast = resolve; });
        if (!session.ignoreFast) session.fastMode = { available: true, enabled: body.message === "/fast on" };
        emit(session, { type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-fast", statusText: JSON.stringify(session.fastMode) });
      } else if (/^\/agentbox-subagents(?: |$)/.test(body.message)) {
        assert.equal(request.headers["x-pi-session-id"], session.nativeSessionId, "subagent settings retain native identity");
        assert.deepEqual(Object.keys(body).sort(), ["message", "type"], "subagent settings exclude draft, attachments and queue behavior");
        assert.equal(session.streaming, false, "subagent settings run idle only");
        if (session.holdSubagents) await new Promise((resolve) => { session.releaseSubagents = resolve; });
        const arg = body.message.split(" ")[1];
        if (arg === "reset") session.subagentCap = 4;
        else if (arg && Number(arg) <= 8) session.subagentCap = Number(arg);
        emit(session, { type: "extension_ui_request", method: "notify", message: arg && Number(arg) > 8 ? "Subagent cap exceeds managed ceiling 8" : `Subagent concurrency: ${session.subagentCap || 4}; managed ceiling: 8`, notifyType: "info" });
      } else if (body.message.startsWith("/agentbox-defaults ")) {
        if (session.rejectDefaults) return json(response, 403, { error: { code: "command_forbidden", message: "Defaults prompt forbidden" } });
        assert.deepEqual(Object.keys(body).sort(), ["message", "type"], "settings sends no draft/images or queue behavior");
        if (session.holdDefaults) await new Promise((resolve) => { session.releaseDefaults = resolve; });
        const match = /^\/agentbox-defaults save (\S+) (off|minimal|low|medium|high|xhigh|max) (on|off)$/.exec(body.message);
        assert.ok(match, "one combined defaults command");
        const model = models.find((model) => `${model.provider}/${model.id}` === match[1]);
        assert.ok(model, "saved model comes from catalog");
        const defaults = { defaultModel: structuredClone(model), defaultThinking: match[2], defaultAuto: match[3] === "on" };
        if (defaults.defaultAuto) {
          session.pendingDefaults = defaults;
          requestUi(session, { method: "confirm", title: "Enable auto by default?", message: "Future sessions automatically approve asks. Current session unchanged." });
        } else Object.assign(session, defaults);
        emit(session, { type: "extension_ui_request", method: "notify", message: "Global defaults: current session unchanged.", notifyType: "info" });
      } else if (session.streaming) {
        session.queued.push(body.message);
        emit(session, { type: "queue_update", steering: [], followUp: session.queued });
      } else {
        session.streaming = true;
        complete(session, { role: "user", content: [{ type: "text", text: body.message }, ...(body.images || [])], timestamp: ++tick });
        emit(session, { type: "agent_start" });
        session.partial = { role: "assistant", content: [], timestamp: ++tick };
        emit(session, { type: "message_start", message: session.partial });
      }
      if (body.message === "ambiguous acceptance") {
        // Break the response after headers, not an empty socket that Chromium
        // may transparently retry before exposing the response to fetch.
        response.writeHead(200, { "Content-Type": "application/json" }); response.write("{");
        setTimeout(() => response.destroy(), 30); return;
      }
      if (body.message === "delayed acceptance") await new Promise((resolve) => { session.releasePrompt = resolve; });
    } else throw new Error(`Unhandled fixture command ${body.type}`);
    const result = { type: "response", command: body.type, success: true, ...(data === undefined ? {} : { data }) };
    // Match the supervisor: read snapshots are HTTP-only, not SSE replay data.
    if (!["get_state", "get_messages", "get_available_models", "get_commands", "get_available_thinking_levels"].includes(body.type)) emit(session, result);
    json(response, 200, result);
  } catch (error) { serverErrors.push(error.stack); if (!response.headersSent) json(response, 500, { error: { message: error.message } }); else response.destroy(); }
});
await new Promise((resolve) => server.listen(serveOnly ? Number(process.env.PORT || 4173) : 0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
if (serveOnly) {
  console.log(`Pi RPC fixture: ${origin} (test token: smoke-token)`);
  await new Promise((resolve) => server.once("close", resolve));
  process.exit(0);
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const output = process.env.SMOKE_OUTPUT_DIR || tmpdir();
assert.ok((await stat(output)).isDirectory(), "Screenshot output directory must already exist");
const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });

async function until(check, label) {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
async function login(page, token = "smoke-token") {
  await page.locator("#token").fill(token); await page.locator("#login-submit").click();
  if (token === "smoke-token") await page.locator("#login-dialog").waitFor({ state: "hidden" });
  else await page.locator("#login-error").waitFor({ state: "visible" });
}
async function noOverflow(page) {
  assert.deepEqual(await page.evaluate(() => {
    const main = document.querySelector(".main");
    return { document: document.documentElement.scrollWidth <= innerWidth, workspace: main.scrollWidth <= main.clientWidth };
  }), { document: true, workspace: true });
}

async function responsiveSmoke() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
  const page = await context.newPage(); page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  const el = (id) => page.locator(`#${id}`);
  const screenshot = (name) => page.screenshot({ path: join(output, `pi-responsive-${name}.png`) });
  const toggle = el("actions-toggle"), pane = el("context-pane"), sidebar = el("sidebar");
  const prompt = el("prompt"), close = el("close-context-pane");
  const preview = page.locator(".browser-viewport");
  const browserResize = page.getByRole("button", { name: "Resize browser preview and pane" });
  const mainInert = () => page.locator(".main").evaluate((node) => node.inert);
  async function checkSplit() {
    await noOverflow(page);
    const chat = await page.locator(".main").boundingBox(), preview = await pane.boundingBox();
    const { width, height } = page.viewportSize();
    assert.equal(chat.x + chat.width, preview.x, "preview does not cover the conversation");
    assert.equal(preview.x + preview.width, width, "preview fits the viewport");
    assert.equal(await mainInert(), false);
    assert.equal(await toggle.isVisible(), true, "actions collapse in a narrow conversation on desktop");
    const send = await el("send").boundingBox();
    assert.ok(send.x + send.width <= preview.x && send.y + send.height <= height, "send stays on screen");
    assert.ok(await el("composer").evaluate(node => node.scrollWidth <= node.clientWidth), "toolbar fits the composer");
  }
  const focused = (locator) => locator.evaluate((node) => node === document.activeElement);
  try {
    await page.goto(origin); await login(page); await noOverflow(page);
    assert.equal(await sidebar.evaluate((node) => node.inert), true, "closed drawer is not keyboard-accessible");
    await screenshot("welcome");
    assert.equal(await el("composer").isVisible(), false, "no inactive phone composer");
    await el("open-drawer").tap();
    assert.equal(await focused(el("close-drawer")), true);
    assert.equal(await mainInert(), true);
    await screenshot("drawer");
    assert.equal(await page.getByRole("button", { name: "Close sessions" }).count(), 1);
    await el("new-folder-button").tap();
    await page.setViewportSize({ width: 640, height: 320 });
    for (const id of ["folder-name", "create-folder"]) {
      const box = await el(id).boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 320, `${id} fits after rotation`);
    }
    await el("folder-name").fill("Responsive/Phone"); await el("create-folder").tap();
    assert.equal(await sidebar.isVisible(), true);
    assert.equal(await focused(page.locator('summary[data-folder-key="main:default:/Responsive/Phone"]')), true);
    await el("close-drawer").tap();
    const starter = page.locator(".starter").first();
    await starter.tap();
    await page.setViewportSize({ width: 320, height: 640 });
    await el("new-name").fill("Responsive layout check"); await el("create-session").tap();
    await until(() => el("session-status").textContent().then((text) => text === "READY"), "session ready");
    assert.equal(await el("conversation").evaluate((node) => node.scrollTop), 0, "new phone session starts at the welcome heading");
    const session = [...sessions.values()][0];
    assert.equal(await prompt.inputValue(), await starter.getAttribute("data-prompt"), "starter becomes an editable draft");
    assert.equal(session.messages.length, 0, "a starter never sends automatically");
    await prompt.fill("Show a wide table and a workspace link"); await el("send").tap();
    await page.getByText("Show a wide table and a workspace link", { exact: true }).waitFor();
    const wide = "abcdefghij".repeat(32);
    complete(session, { role: "assistant", content: [{ type: "text", text: `# Responsive layout fixture\n\n[Open the report](/workspace/project/preview.md)\n\n| Name | ${wide} |\n| --- | --- |\n| Report | Long table content |\n\n\`\`\`text\n${wide}\n\`\`\`` }], timestamp: ++tick });
    session.streaming = false; emit(session, { type: "agent_end" });
    const link = page.getByRole("button", { name: "Preview Open the report" });
    await link.waitFor(); await noOverflow(page);
    await prompt.fill("Draft survives responsive views");
    await noOverflow(page);
    const usable = await page.locator("#conversation").boundingBox();
    assert.ok(usable.height > 160, "320px phone leaves room for the transcript");
    await screenshot("phone");
    await toggle.tap(); await screenshot("actions");
    await el("auto-mode").focus(); await page.keyboard.press("Escape");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await focused(toggle), true);
    await toggle.tap(); await el("open-browser").tap();
    await page.getByText("The agent has not opened a browser.", { exact: false }).waitFor();
    assert.equal(await mainInert(), true);
    const phonePane = { x: 0, y: 0, width: 320, height: 640 };
    assert.deepEqual(await pane.boundingBox(), phonePane);
    assert.equal(await el("context-resizer").isVisible(), false);
    await page.getByRole("button", { name: "Expand preview", exact: true }).tap();
    assert.deepEqual(await pane.boundingBox(), phonePane, "expanding does not split a phone screen");
    assert.equal(await browserResize.isVisible(), false);
    await page.getByRole("button", { name: "Full screen", exact: true }).tap();
    await page.getByRole("button", { name: "Exit fullscreen", exact: true }).tap();
    await screenshot("browser"); await page.keyboard.press("Escape");
    assert.equal(await pane.isVisible(), false);
    assert.equal(await focused(toggle), true);
    await link.tap(); await page.locator("#context-pane-body h1").waitFor();
    await el("download-context-file").waitFor(); await screenshot("file");
    assert.equal(await focused(close), true);
    const download = page.waitForEvent("download"); await el("download-context-file").tap();
    assert.equal((await download).suggestedFilename(), "preview.md");
    await close.tap();
    assert.equal(await mainInert(), false);
    assert.equal(await prompt.inputValue(), "Draft survives responsive views");
    await el("open-drawer").tap();
    await page.setViewportSize({ width: 768, height: 1024 });
    await until(async () => !await mainInert(), "tablet restores conversation after drawer closes");
    await noOverflow(page); await screenshot("tablet");
    assert.equal(await el("drawer-shade").isVisible(), false);
    assert.equal(await el("sidebar-resizer").isVisible(), true);
    assert.equal(await toggle.isVisible(), true);
    const tabletMain = await page.locator(".main").boundingBox();
    await toggle.tap(); await el("open-browser").tap();
    await page.getByRole("button", { name: "Expand preview", exact: true }).tap();
    assert.deepEqual(await pane.boundingBox(), tabletMain, "tablet preview fills the conversation column, not the sidebar");
    assert.equal(await sidebar.evaluate((node) => node.inert), false);
    assert.equal(await mainInert(), true);
    await screenshot("tablet-preview");
    await close.tap();
    await page.setViewportSize({ width: 667, height: 375 });
    const question = requestUi(session, { method: "confirm", title: "Review changes on a short screen?", message: "This synthetic request verifies the action buttons remain reachable." });
    const confirm = page.getByRole("button", { name: "Confirm", exact: true });
    await confirm.waitFor(); await noOverflow(page); await screenshot("landscape");
    await confirm.tap();
    await until(() => !session.pendingUi.some(({ id }) => id === question), "landscape approval submitted");
    await el("send").waitFor();
    const send = await el("send").boundingBox();
    assert.ok(send.y + send.height <= 375, "composer fits after a landscape approval");
    await page.setViewportSize({ width: 1440, height: 1000 });
    assert.equal(await toggle.isVisible(), false);
    assert.equal(await el("open-browser").isVisible(), true, "desktop keeps inline actions");
    await el("open-browser").click();
    await page.getByRole("button", { name: "Expand preview", exact: true }).click();
    await checkSplit();
    await toggle.click(); await el("auto-mode").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await focused(toggle), true);
    await browserResize.scrollIntoViewIfNeeded();
    const beforePane = await pane.boundingBox(), beforePreview = await preview.boundingBox();
    const corner = await browserResize.boundingBox();
    assert.ok(Math.abs(corner.x - beforePreview.x) <= 2);
    assert.ok(Math.abs(corner.y + corner.height - beforePreview.y - beforePreview.height) <= 2);
    const x = corner.x + corner.width / 2, y = corner.y + corner.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down(); await page.mouse.move(x + 120, y - 80, { steps: 4 }); await page.mouse.up();
    const afterPane = await pane.boundingBox(), afterPreview = await preview.boundingBox();
    assert.equal(afterPane.width, beforePane.width - 120, "narrowing the preview gives width back to the conversation");
    assert.equal(afterPane.x + afterPane.width, beforePane.x + beforePane.width);
    assert.equal(afterPreview.width, beforePreview.width - 120);
    assert.equal(afterPreview.height, beforePreview.height - 80);
    await page.getByRole("button", { name: "Full screen", exact: true }).click();
    assert.equal(await browserResize.isVisible(), false);
    await page.getByRole("button", { name: "Exit fullscreen", exact: true }).click();
    await close.click();
    await link.click(); await page.locator("#context-pane-body h1").waitFor();
    assert.equal(await mainInert(), false, "desktop keeps the composer available alongside the preview");
    assert.equal(await el("context-resizer").isVisible(), true);
    await noOverflow(page); await screenshot("desktop");
    await page.setViewportSize({ width: 1024, height: 600 });
    await checkSplit();
    await page.setViewportSize({ width: 1536, height: 864 });
    await el("context-resizer").press("End");
    await checkSplit();
    await close.click();
    assert.equal(await toggle.isVisible(), false, "inline actions return when the preview closes");
    // Change only the height. Browser letterboxing is outside the page viewport.
    for (const height of [600, 681, 600]) {
      await page.setViewportSize({ width: 1400, height });
      const gaps = await page.evaluate(() => {
        const bottom = document.documentElement.clientHeight;
        return ["#workspace", "#sidebar", ".main", ".compose-area"].map(selector =>
          [selector, bottom - document.querySelector(selector).getBoundingClientRect().bottom]);
      });
      for (const [selector, gap] of gaps) assert.ok(Math.abs(gap) <= 1, `${selector} bottom gap at ${height}px: ${gap}px`);
    }
    assert.equal(await prompt.inputValue(), "Draft survives responsive views");
    assert.deepEqual(errors, []); assert.deepEqual(serverErrors, []);
    console.log("Responsive browser smoke passed: 320px and 390px phones, 667px landscape, 768px tablet, 1024px/1440px/1536px desktop splits");
  } finally { await context.close(); }
}

async function recoverySmoke() {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, isMobile: mobile, hasTouch: mobile });
    const page = await context.newPage(); page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const el = (id) => page.locator(`#${id}`);
    const sidebar = async () => { if (mobile) await el("open-drawer").click(); };
    const ready = () => until(async () => await el("session-status").textContent() === "READY" && await el("connection-label").textContent() === "Connected", "recovery ready");
    const tabIds = () => page.locator(".session-tab").evaluateAll((nodes) => nodes.map((node) => node.dataset.id));
    const writes = () => calls.filter((call) => call.method !== "GET" && !call.command?.type?.startsWith("get_")).length;
    try {
      await page.goto(origin);
      await el("remember-token").check(); await login(page);
      for (const name of ["Recovery first", "Recovery second"]) {
        await sidebar(); await el("new-session").click();
        await el("new-name").fill(name); await el("create-session").click(); await ready();
      }
      const ids = await tabIds(), selected = ids[1], session = sessions.get(selected);
      assert.equal(ids.length, 2);
      await el("prompt").fill("Unsent mobile draft");
      const before = writes();
      await context.setOffline(true);
      await until(() => el("connection-label").textContent().then((text) => text === "Offline"), "offline detected");
      assert.equal(await el("send").isDisabled(), true);
      await context.setOffline(false); await ready();
      assert.equal(await el("prompt").inputValue(), "Unsent mobile draft");
      assert.deepEqual(await tabIds(), ids);

      // Private-network loss does not necessarily change navigator.onLine.
      await page.route("**/v1/**", (route) => route.abort("failed"));
      disconnect(session);
      await until(() => el("connection-label").textContent().then((text) => text === "Reconnecting"), "VPN interruption detected");
      assert.equal(await page.evaluate(() => navigator.onLine), true);
      await page.unroute("**/v1/**"); await ready();
      assert.equal(await el("prompt").inputValue(), "Unsent mobile draft");

      const subscriptions = session.subscriptions;
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
      assert.equal(await el("login-dialog").isVisible(), false, "cached page suspension is not logout");
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      await ready();
      await until(() => session.subscriptions > subscriptions, "cached page stream replaced");
      assert.equal(await el("prompt").inputValue(), "Unsent mobile draft");
      assert.deepEqual(await tabIds(), ids);
      assert.equal(writes(), before, "recovery never replays writes");

      // Remembered startup during VPN failure keeps credentials and navigation.
      await page.route("**/v1/**", (route) => route.abort("failed"));
      await page.reload();
      await until(() => el("login-error").textContent().then((text) => text.includes("secure network/VPN")), "startup retries VPN failure");
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), "smoke-token");
      assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem("agentbox.pi.open-tabs.v1"))), { ids, selected });
      await page.unroute("**/v1/**");
      await el("login-dialog").waitFor({ state: "hidden" }); await ready();
      assert.deepEqual(await tabIds(), ids);
      assert.equal(await page.locator(".session-tab.active").getAttribute("data-id"), selected);
      assert.equal(await el("prompt").inputValue(), "", "refresh does not persist drafts");
      assert.equal(writes(), before, "refresh restoration does not start sessions or replay writes");

      // A suspended remembered login must not recreate a credential cleared by another tab.
      const connected = await context.newPage();
      await connected.goto(origin);
      await connected.locator("#login-dialog").waitFor({ state: "hidden" });
      const peer = await context.newPage();
      await peer.route("**/v1/sessions", route => route.abort("failed"));
      await peer.goto(origin);
      await peer.getByRole("alert").filter({ hasText: "retrying automatically" }).waitFor();
      await sidebar(); await el("logout").click();
      await peer.unroute("**/v1/sessions");
      await peer.locator("#login-submit:enabled").waitFor({ state: "attached" });
      assert.equal(await peer.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), null, "logout survives a pending remembered login");
      assert.equal(await peer.locator("#login-dialog").isVisible(), true);
      await connected.locator("#login-dialog").waitFor({ state: "visible" });
      assert.equal(await connected.locator(".session-item").count(), 0, "logout clears another remembered workspace");
      await connected.close(); await peer.close();
      await el("remember-token").check(); await login(page);
      for (const id of ids) {
        await sidebar(); await page.locator(`.session-project [data-session-key="runtime:${id}"]`).click(); await ready();
      }

      // Closing a tab, last-tab close and explicit logout stay closed on reload.
      if (mobile) {
        await el("open-tabs").click();
        await page.locator(`.mobile-tab-row[data-id="${selected}"] .mobile-tab-close`).click();
        await el("close-tabs").click();
      } else await page.locator(`.session-tab[data-id="${selected}"] .session-tab-close`).click();
      await ready();
      await page.reload(); await el("login-dialog").waitFor({ state: "hidden" }); await ready();
      assert.deepEqual(await tabIds(), [ids[0]]);
      if (mobile) {
        await el("open-tabs").click(); await page.locator(".mobile-tab-close").click();
      } else await page.locator(".session-tab-close").click();
      await page.reload(); await el("login-dialog").waitFor({ state: "hidden" });
      assert.deepEqual(await tabIds(), []);
      await sidebar(); await el("logout").click();
      assert.equal(await page.evaluate(() => sessionStorage.getItem("agentbox.pi.open-tabs.v1")), null);
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), null);
      await login(page, "invalid\u2603");
      assert.match(await el("login-error").textContent(), /printable ASCII/);
      await page.route("**/v1/sessions", route => route.abort("failed"));
      await el("token").fill("smoke-token"); await el("login-submit").click();
      await page.getByRole("alert").filter({ hasText: "retrying automatically" }).waitFor();
      await el("cancel-login").click();
      await page.unroute("**/v1/sessions");
      assert.equal(await el("token").isEnabled(), true);
      assert.equal(await el("token").inputValue(), "");
      await login(page); // Default login still never stores a credential.
      await sidebar(); await el("new-session").click();
      await el("new-name").fill("Manual login restore"); await el("create-session").click(); await ready();
      const manualIds = await tabIds();
      await page.evaluate(() => {
        const key = "agentbox.pi.open-tabs.v1", tabs = JSON.parse(sessionStorage.getItem(key));
        tabs.ids.push("inaccessible-runtime"); sessionStorage.setItem(key, JSON.stringify(tabs));
      });
      await page.reload(); await el("login-dialog").waitFor({ state: "visible" });
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), null);
      await login(page); await ready();
      assert.deepEqual(await tabIds(), manualIds, "manual login restores accessible tabs only");
      await page.evaluate(() => {
        localStorage.setItem("agentbox.pi.recents.v1", JSON.stringify([{ id: "old", title: "private prompt" }]));
        localStorage.setItem("agentbox.pi.auth-token.v1", "rejected-fixture-token");
      });
      await page.reload();
      await until(() => el("login-error").textContent().then((text) => text.includes("Invalid smoke token")), "rejected remembered login");
      assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("agentbox.pi.recents.v1"))), [{ id: "old" }], "old title removed even before successful login");
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), null);
      assert.equal(await page.evaluate(() => sessionStorage.getItem("agentbox.pi.open-tabs.v1")), null);
      assert.deepEqual(errors, []);
      console.log(`${mobile ? "mobile" : "desktop"}: PASS refresh tabs/selection, offline/online, VPN loss/startup recovery, cached page resume, draft retention, no write replay, close/logout persistence, manual/rejected login`);
    } finally { await context.close(); }
  }
}

async function tabsSmoke() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage(); page.setDefaultTimeout(12_000);
  const errors = []; page.on("pageerror", (error) => errors.push(error.message));
  const el = (id) => page.locator(`#${id}`);
  const ready = () => until(() => el("session-status").textContent().then((text) => text === "READY"), "tab ready");
  const ids = [];
  const creations = () => calls.filter((call) => call.method === "POST" && call.path === "/v1/sessions").length;
  try {
    await page.goto(origin); await login(page);
    assert.equal(await el("open-tabs").isDisabled(), true);
    for (let i = 0; i < 8; i++) {
      await el("open-drawer").tap(); await el("new-session").tap();
      await el("new-name").fill(`${i + 1}. A readable conversation title with enough detail to identify the session`);
      await el("create-session").tap(); await el("new-dialog").waitFor({ state: "hidden" }); await ready();
      ids.push(await page.locator(".session-tab.active").getAttribute("data-id"));
      if (!i) await el("prompt").fill("First tab draft stays here");
    }
    const created = creations();
    assert.equal(await el("session-tabs").isVisible(), false);
    assert.equal(await el("open-tabs-count").textContent(), "8");
    assert.ok((await page.locator(".topbar").boundingBox()).height <= 64, "no extra phone tab strip");
    await noOverflow(page);
    await page.screenshot({ path: join(output, "pi-tabs-phone.png") });
    await el("open-tabs").tap();
    assert.equal(await el("open-tabs").getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator(".mobile-tab-row").count(), 8);
    assert.equal(await el("mobile-tabs").evaluate((node) => node.scrollHeight > node.clientHeight), true, "many conversations scroll within the sheet");
    for (const selector of [".mobile-tab-select", ".mobile-tab-close", "#close-tabs"]) {
      const box = await page.locator(selector).first().boundingBox();
      assert.ok(box.height >= 44 && box.width >= 44, `${selector} has a touch-sized target`);
    }
    await page.screenshot({ path: join(output, "pi-tabs-sheet.png") });
    await page.locator(`.mobile-tab-row[data-id="${ids[0]}"] .mobile-tab-select`).tap(); await ready();
    assert.equal(await el("tabs-dialog").isVisible(), false);
    assert.equal(await el("prompt").inputValue(), "First tab draft stays here");
    const subscriptions = sessions.get(ids[0]).subscriptions;
    await el("open-tabs").tap();
    await page.locator(`.mobile-tab-row[data-id="${ids[0]}"] .mobile-tab-select`).tap();
    assert.equal(sessions.get(ids[0]).subscriptions, subscriptions, "selecting current tab does not reconnect");
    await el("open-tabs").tap();
    await page.locator(`.mobile-tab-row[data-id="${ids[7]}"] .mobile-tab-close`).tap();
    assert.equal(await el("tabs-dialog").isVisible(), true, "closing a background tab keeps the sheet open");
    assert.equal(await page.locator(".mobile-tab-row").count(), 7);
    await page.locator(`.mobile-tab-row[data-id="${ids[0]}"] .mobile-tab-close`).tap(); await ready();
    assert.equal(await el("tabs-dialog").isVisible(), true, "closing the current tab keeps the sheet open");
    assert.equal(await page.locator(".mobile-tab-row.active").getAttribute("data-id"), ids[1]);
    assert.equal(await page.locator(":focus").getAttribute("class"), "mobile-tab-close");
    await page.keyboard.press("Escape");
    await el("tabs-dialog").waitFor({ state: "hidden" });
    assert.equal(await el("open-tabs").evaluate((node) => node === document.activeElement), true);
    await el("open-tabs").tap(); await page.mouse.click(2, 2);
    await el("tabs-dialog").waitFor({ state: "hidden" });
    for (const [width, height] of [[320, 640], [667, 375]]) {
      await page.setViewportSize({ width, height }); await noOverflow(page);
      await el("open-tabs").tap();
      const box = await el("tabs-dialog").boundingBox();
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height);
      assert.ok((await el("mobile-tabs").boundingBox()).height > 80, "short screens retain a scrollable tab list");
      await el("close-tabs").tap();
    }
    await el("open-tabs").tap();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await el("tabs-dialog").waitFor({ state: "hidden" });
    assert.equal(await el("open-tabs").isVisible(), false);
    assert.equal(await el("session-tabs").isVisible(), true, "desktop keeps its tab strip");
    await page.locator(`.session-tab[data-id="${ids[2]}"] .session-tab-select`).click(); await ready();
    assert.equal(creations(), created, "switching and closing tabs never starts sessions");
    assert.equal(sessions.has(ids[0]) && sessions.has(ids[7]), true, "closed tabs leave Pi sessions running");
    assert.deepEqual(errors, []);
    console.log("Mobile tabs: PASS 320/390px and landscape, readable scrollable sheet, touch targets, draft-preserving switch, current-tab no-op, close/focus/Escape/backdrop, desktop unchanged");
  } finally { await context.close(); }
}

async function cacheSmoke() {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, isMobile: mobile, hasTouch: mobile });
    const page = await context.newPage(); page.setDefaultTimeout(12_000);
    const errors = []; page.on("pageerror", (error) => errors.push(error.message));
    const el = (id) => page.locator(`#${id}`);
    const ready = () => until(async () => ["READY", "WORKING"].includes(await el("session-status").textContent()) && await el("connection-label").textContent() === "Connected", "cached conversation ready");
    const historyReads = (id) => calls.filter((call) => call.id === id && call.command?.type === "get_messages").length;
    const select = async (id) => {
      if (mobile) {
        await el("open-tabs").click(); await page.locator(`.mobile-tab-row[data-id="${id}"] .mobile-tab-select`).click();
      } else await page.locator(`.session-tab[data-id="${id}"] .session-tab-select`).click();
      await ready();
    };
    try {
      await page.goto(origin); await login(page);
      const ids = [];
      for (const name of ["Cached conversation", "Other cached conversation"]) {
        if (mobile) await el("open-drawer").click();
        await el("new-session").click(); await el("new-name").fill(name); await el("create-session").click();
        await el("new-dialog").waitFor({ state: "hidden" }); await ready();
        ids.push(await page.locator(".session-tab.active").getAttribute("data-id"));
      }
      const [a, b] = ids, session = sessions.get(a);
      assert.equal(historyReads(a), 1); assert.equal(historyReads(b), 1);
      complete(session, { role: "user", content: "A question while away\n\n".repeat(80), timestamp: ++tick });
      complete(session, { role: "assistant", content: "The missed answer", timestamp: ++tick });
      emit(session, { type: "agent_settled" });
      await select(a);
      await page.getByText("The missed answer", { exact: true }).waitFor();
      assert.equal(historyReads(a), 1, "switching back replays missed messages instead of fetching history");
      assert.equal(await page.locator("article.message").count(), 2);
      await el("prompt").fill("Draft retained across cached switches");
      const scrollTop = () => el("conversation").evaluate(node => node.scrollTop);
      await el("conversation").evaluate(node => { node.scrollTop = 360; });
      await el("jump-latest").waitFor({ state: "visible" });
      await select(b); await select(a);
      assert.equal(await scrollTop(), 360, "tab switch restores the reading position");
      const beforeWake = session.subscriptions;
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await until(() => session.subscriptions > beforeWake, "foreground stream replaced"); await ready();
      assert.equal(await scrollTop(), 360, "foreground recovery keeps the reading position");
      await el("jump-latest").click();
      await select(b); await select(a);
      assert.ok(await el("conversation").evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 2), "following latest survives switching tabs");
      assert.equal(historyReads(a), 1); assert.equal(historyReads(b), 1);
      assert.equal(await el("prompt").inputValue(), "Draft retained across cached switches");
      assert.equal(await page.locator("article.message").count(), 2, "overlapping replay never duplicates messages");

      const subscriptions = session.subscriptions;
      disconnect(session);
      await until(() => session.subscriptions > subscriptions, "cached EOF reconnect"); await ready();
      assert.equal(historyReads(a), 1, "reconnect retains its cached transcript");
      await select(b);
      const message = { role: "assistant", content: [{ type: "text", text: "" }], timestamp: ++tick };
      session.streaming = true;
      emit(session, { type: "message_start", message });
      update(session, { type: "text_delta", contentIndex: 0, delta: "Live prefix " });
      await select(a); await page.getByText("Live prefix", { exact: false }).waitFor();
      assert.equal(historyReads(a), 1);
      await select(b);
      update(session, { type: "text_delta", contentIndex: 0, delta: "and missed tail" });
      complete(session, { ...message, content: [{ type: "text", text: "Live prefix and missed tail" }] });
      session.streaming = false; emit(session, { type: "agent_settled" });
      await select(a); await page.getByText("Live prefix and missed tail", { exact: true }).waitFor();
      assert.equal(await page.locator("article.message").count(), 3);
      assert.equal(historyReads(a), 1, "live partial replay needs no transcript download");

      await select(b);
      complete(session, { role: "assistant", content: "After replay window eviction", timestamp: ++tick });
      emit(session, { type: "agent_settled" });
      session.events = session.events.slice(-1); // Cached cursor is now too old.
      await select(a); await page.getByText("After replay window eviction", { exact: true }).waitFor();
      assert.equal(historyReads(a), 2, "expired replay falls back to one full history read");

      await select(b);
      session.messages = [{ role: "assistant", content: "Compacted context", timestamp: ++tick }];
      emit(session, { type: "compaction_end" });
      await select(a); await page.getByText("Compacted context", { exact: true }).waitFor();
      assert.equal(historyReads(a), 3, "compaction invalidates the cached history");
      assert.equal(await page.locator("article.message").count(), 1);

      await select(b);
      session.nativeSessionId = randomUUID(); session.events = [];
      session.messages = [{ role: "user", content: "Replacement conversation", timestamp: ++tick }];
      emit(session, { type: "supervisor", event: "conversation_changed", nativeSessionId: session.nativeSessionId });
      await select(a); await page.getByText("Replacement conversation", { exact: true }).waitFor();
      assert.equal(historyReads(a), 4, "native replacement never reuses old history");
      assert.equal(await page.locator("article.message").count(), 1);
      assert.equal(await el("prompt").inputValue(), "Draft retained across cached switches");
      if (mobile) await el("open-drawer").click();
      await el("refresh-sessions").click();
      if (mobile) await el("close-drawer").click();
      await until(() => historyReads(a) === 5, "manual Refresh forces authoritative history"); await ready();
      assert.deepEqual(errors, []);
      console.log(`${mobile ? "mobile" : "desktop"}: PASS one initial history read, cached tab switches/EOF, missed messages/partial replay, no duplicates, eviction/compaction/native/manual fallbacks`);
    } finally { await context.close(); }
  }
}

try {
  if (cacheOnly) await cacheSmoke();
  else if (tabsOnly) await tabsSmoke();
  else if (recoveryOnly) await recoverySmoke();
  else if (responsiveOnly) await responsiveSmoke();
  else for (const [label, viewport] of [["desktop", { width: 1440, height: 1000 }], ["mobile", { width: 390, height: 844 }]]) {
    // Each viewport starts with a clean runtime as well as a clean browser.
    sessions.clear(); saved.clear(); archived.clear(); serverFolders.clear(); activity.clear(); calls.length = 0;
    idleTimeoutMs = null; hiddenServers = [];
    const context = await browser.newContext({ viewport, isMobile: label === "mobile", hasTouch: label === "mobile", deviceScaleFactor: 1 });
    const page = await context.newPage(); page.setDefaultTimeout(12_000);
    const errors = [];
    const watch = (page) => {
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push(message.text()); });
    };
    watch(page);
    const mobile = label === "mobile";
    const openSidebar = async () => { if (mobile && !await page.locator("#sidebar").isVisible()) await page.locator("#open-drawer").click(); };
    const projects = page.locator("#sessions > .session-project");
    const projectRow = name => projects.locator(".session-item").filter({ hasText: name });
    const selectTab = async (name) => {
      if (mobile) await page.locator("#open-tabs").click();
      await page.locator(mobile ? ".mobile-tab-select" : ".session-tab-select").filter({ hasText: name }).click();
    };
    const closeTab = async (name) => {
      if (mobile) await page.locator("#open-tabs").click();
      await page.getByRole("button", { name: `Close tab: ${name}`, exact: true }).click();
      if (await page.locator("#close-tabs").isVisible()) await page.locator("#close-tabs").click();
    };
    const clickAction = async (id) => {
      const toggle = page.locator("#actions-toggle");
      if (await toggle.isVisible() && await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
      await page.locator(`#${id}`).click();
    };
    const drawerClosed = async () => assert.deepEqual(await page.evaluate(() => ({
      open: document.querySelector("#sidebar").classList.contains("open"),
      expanded: document.querySelector("#open-drawer").getAttribute("aria-expanded"),
      shade: document.querySelector("#drawer-shade").hidden,
      inert: document.querySelector(".main").inert,
    })), { open: false, expanded: "false", shade: true, inert: false }, "selection closes drawer and restores composer interaction");
    const creations = () => calls.filter((call) => call.method === "POST" && call.path === "/v1/sessions").length;
    const traffic = (session) => ({
      subscriptions: session.subscriptions,
      metadata: calls.filter((call) => call.id === session.id && call.method === "GET").length,
      rpc: calls.filter((call) => call.id === session.id && call.command).map((call) => call.command.type),
      creations: creations(),
    });
    try {
      await page.goto(origin); await login(page, "wrong-token");
      assert.equal(await page.locator("#token").inputValue(), "");
      await login(page); await noOverflow(page);
      if (process.env.SETTINGS_ONLY === "1") {
        // Both project and server preferences work before starting any session.
        await openSidebar(); await projects.locator(".project-mcp-button").click();
        const servers = page.locator("#project-mcp-servers fieldset");
        await servers.first().getByRole("checkbox").check();
        await servers.last().locator("textarea").fill("lookup\nlookup");
        await page.locator("#save-project-mcp").click();
        await page.locator("#project-mcp-status").filter({ hasText: "Saved" }).waitFor();
        assert.deepEqual(hiddenServers, [{ server: "fixture-docs", tools: null }, { server: "fixture-search", tools: ["lookup"] }]);
        await page.locator("#close-project-mcp").click();
        await page.locator("#settings").click();
        await page.locator("#browser-idle-mode").selectOption("custom");
        const seconds = page.locator("#browser-idle-seconds"), save = page.locator("#save-browser-idle-timeout");
        await seconds.fill("9"); assert.equal(await save.isDisabled(), true);
        await seconds.fill("12.5"); await save.click();
        await page.locator("#browser-idle-status").filter({ hasText: "Saved" }).waitFor();
        assert.equal(idleTimeoutMs, 12500);
        await page.locator("#close-settings").click();
        assert.equal(creations(), 0);
      }
      if (process.argv.includes("--window")) {
        await openSidebar(); await page.locator("#new-session").click();
        await page.locator("#new-name").fill(`${label} context test`);
        await page.locator("#create-session").click();
        await until(() => page.locator("#fast-mode").isEnabled(), "session ready");
        const session = [...sessions.values()].find((s) => s.name === `${label} context test`);
        await page.locator("#prompt").fill("Keep this draft");
        await until(() => page.locator("#session-usage").textContent().then(text => text.includes("$0.04")), "usage summary");
        await page.locator("#session-usage").click();
        assert.match(await page.locator("#usage-breakdown").textContent(), /fixture\/model/);
        await page.locator("#usage-close").click();
        const button = page.locator("#context-window");
        assert.equal(await button.isVisible(), false, "unsupported models");
        session.contextLimits = { defaultTokens: 272000, minTokens: 64000, maxTokens: 872000, usedTokens: 218000 };
        emit(session, { type: "response", command: "set_context_window", success: true });
        await button.click();
        assert.match(await page.locator("#window-usage").textContent(), /218,000 \/ 272,000/);
        await page.locator("#window-preset").selectOption("custom");
        for (const value of ["110000", "872001", "450000.5"]) {
          await page.locator("#window-tokens").fill(value);
          assert.equal(await page.locator("#window-apply").isDisabled(), true);
        }
        await page.locator("#window-tokens").fill("456789");
        await page.locator("#window-apply").click();
        await until(() => button.getAttribute("title").then((v) => v.includes("456,789")), "confirmed custom window");
        await noOverflow(page);
        await button.click();
        assert.equal(await page.locator("#window-tokens").inputValue(), "456789");
        await page.locator("#window-preset").selectOption("default");
        await page.locator("#window-apply").click();
        await until(() => button.getAttribute("title").then((v) => v.includes("272,000")), "restored default");
        assert.deepEqual(calls.filter((call) => call.id === session.id && call.command?.type === "set_context_window").map((call) => call.command.tokens), [456789, null]);
        session.streaming = true;
        emit(session, { type: "agent_start" });
        await until(() => button.isDisabled(), "window locked during streaming");
        await clickAction("fast-mode");
        await until(() => page.locator("#fast-mode").getAttribute("aria-pressed").then((v) => v === "true"), "Fast during streaming");
        assert.equal(await page.locator("#stop").isVisible(), true, "Fast did not stop the run");
        assert.equal(await page.locator("#prompt").inputValue(), "Keep this draft");
        await noOverflow(page);
        assert.deepEqual(errors, []);
        console.log(`${label} context window and streaming Fast passed`);
        continue;
      }
      if (label === "desktop") {
        await page.keyboard.press("n");
        assert.equal(await page.locator("#new-dialog").isVisible(), true);
        assert.equal(await page.locator("#new-name").inputValue(), "", "shortcut must not type a session name");
        await page.keyboard.press("Escape");
        const handle = page.locator("#sidebar-resizer"), box = await handle.boundingBox();
        const before = await page.locator("#sidebar").evaluate((node) => node.getBoundingClientRect().width);
        const contentBefore = await page.locator(".compose-area").evaluate((node) => node.getBoundingClientRect().width);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2); await page.mouse.up();
        assert.equal(await page.locator("#sidebar").evaluate((node) => node.getBoundingClientRect().width), before + 60);
        assert.equal(await page.locator(".compose-area").evaluate((node) => node.getBoundingClientRect().width), contentBefore - 60);
        await handle.press("ArrowLeft");
        assert.equal(await handle.getAttribute("aria-valuenow"), String(before + 50));
        await handle.press("Home");
        assert.equal(await page.locator("#sidebar").evaluate((node) => node.getBoundingClientRect().width), 64);
        await noOverflow(page);
        const newSession = page.getByRole("button", { name: "New session", exact: true });
        assert.equal(await newSession.isVisible(), true, "collapsed rail keeps New session visible");
        const bubble = await newSession.boundingBox();
        assert.equal(bubble.width, bubble.height, "collapsed New session is a circular bubble");
        await newSession.click();
        assert.equal(await page.locator("#new-dialog").isVisible(), true);
        assert.equal(await page.locator("#sidebar").evaluate((node) => node.getBoundingClientRect().width), 64, "creating a session needs no sidebar expansion");
        await page.locator("#cancel-new").click();
        await handle.press("ArrowRight");
        assert.equal(await handle.getAttribute("aria-valuenow"), "220");
        await noOverflow(page);
      } else assert.equal(await page.locator("#sidebar-resizer").isVisible(), false);
      await openSidebar(); await page.locator("#new-session").click();
      const sessionName = `${label} coding session [slow snapshot]`;
      assert.equal(await page.locator("#new-profile").count(), 0, "new session has no profile picker");
      assert.equal(await page.getByRole("button", { name: "Browse", exact: true }).count(), 0);
      assert.match(await page.locator("#new-project-label").textContent(), /default/);
      assert.ok((await page.locator("#new-project-label").textContent()).includes("/workspace"));
      await page.locator("#new-folder").selectOption("__create__");
      await page.locator("#new-folder-create").fill("Work/Agentbox");
      await page.locator("#new-name").fill(sessionName);
      await page.locator("#create-session").click();
      await until(() => [...sessions.values()].some((session) => session.name === sessionName && session.releaseSnapshot), "initial get_messages reached fixture gate");
      const session = [...sessions.values()].find((session) => session.name === sessionName);
      assert.ok(session);
      const creation = calls.find((call) => call.method === "POST" && call.body?.name === sessionName).body;
      assert.equal(creation.profile, "default");
      assert.equal(creation.folder, "Work/Agentbox");
      assert.equal(creation.cwd, undefined, "project selection uses profile cwd, not an explicit cwd field");
      assert.equal(directoryBrowseCalls, 0, "new session never browses server directories");
      assert.equal(await page.locator('#sessions > .session-project[data-project-profile="default"]').count(), 1, "profiles appear as Projects");
      assert.equal(await page.locator('.archived-sessions [data-folder-path="Work/Agentbox"]').count(), 0, "pinned folders do not create empty archive groups");
      assert.equal(await page.locator("#session-tabs .session-tab-select").count(), 1);
      await until(() => calls.some((call) => call.id === session.id && call.command?.type === "get_state"), "initial state RPC arrived");
      assert.equal(calls.some((call) => call.id === session.id && call.command?.type === "get_available_models"), false, "catalog waits for initial snapshot");
      const initialTraffic = traffic(session);
      await page.locator("#prompt").fill("Draft while syncing");
      for (let click = 0; click < 3; click++) {
        await openSidebar(); await projectRow(session.name).click();
        await drawerClosed();
        assert.equal(await page.locator("#prompt").inputValue(), "Draft while syncing");
      }
      // Give accidental restarts time to reach the fixture before releasing the original read.
      await page.waitForTimeout(250);
      assert.deepEqual(traffic(session), initialTraffic, "same-session clicks during initial snapshot do not restart any requests");
      assert.equal(session.initialSnapshotResponse.destroyed, false, "initial get_messages was not aborted");
      assert.equal(session.subscriptions, 0, "SSE waits for the original snapshot");
      assert.equal(await page.locator("#session-status").textContent(), "SYNCING");
      session.releaseSnapshot();
      await until(() => session.clients.size === 1 && page.locator("#connection-label").textContent().then((text) => text === "Connected"), "initial stream connected");
      await until(() => page.locator("#session-status").textContent().then((text) => text === "READY"), "session ready");
      assert.equal(session.subscriptions, 1);
      if (process.env.FOLDERS_TABS_ONLY === "1") {
        await page.locator("#prompt").fill("First session draft");
        await openSidebar();
        assert.deepEqual(await page.locator(".section-actions").evaluate((root) => [...root.querySelectorAll("button")].map((button) => button.id)), ["new-folder-button", "refresh-sessions"], "New folder sits before Refresh");
        await page.locator("#new-folder-button").click();
        await page.locator("#folder-name").fill("Inbox/Empty");
        await page.locator("#create-folder").click();
        await until(() => page.locator('.session-folder[data-folder-path="Inbox/Empty"] .folder-empty').count().then((count) => count === 1), "empty pinned folder appears");
        assert.equal(
          await page.evaluate(() => localStorage.getItem("agentbox.pi.pinned-folders.v1")),
          JSON.stringify([["default", "Inbox/Empty"], ["default", "Work/Agentbox"]]),
        );
        const parentFolder = page.locator('summary[data-folder-key="main:default:/Work"]').locator("..");
        await parentFolder.locator(":scope > summary").click();
        assert.equal(await parentFolder.getAttribute("open"), null);
        await page.getByRole("button", { name: "New session in default / Work", exact: true }).click();
        assert.equal(await parentFolder.getAttribute("open"), null, "folder + does not toggle collapse");
        assert.equal(await page.locator("#new-folder").inputValue(), "Work");
        assert.match(await page.locator("#new-project-label").textContent(), /default/);
        assert.equal(await page.locator("#new-folder-create-wrap").isHidden(), true);
        assert.ok((await page.locator("#new-folder option").evaluateAll((options) => options.map((option) => option.value))).includes("Work/Agentbox"));
        assert.ok((await page.locator("#new-folder option").evaluateAll((options) => options.map((option) => option.value))).includes("__create__"));
        await page.locator("#new-name").fill(`${label} second tab`);
        await page.screenshot({ path: join(output, `pi-folder-picker-${label}.png`) });
        await page.locator("#create-session").click();
        await until(() => page.locator("#session-title").textContent().then((text) => text === `${label} second tab`), "second tab selected");
        await until(() => page.locator("#session-status").textContent().then((text) => text === "READY"), "second tab ready");
        const second = [...sessions.values()].find((item) => item.name === `${label} second tab`);
        assert.equal(serverFolders.get(second.nativeSessionId), "Work");
        assert.equal(await page.locator('summary[data-folder-key="main:default:/Work"]').locator("..").getAttribute("open"), "");
        await page.locator("#prompt").fill("Second session draft");
        assert.equal(await page.locator("#session-tabs .session-tab-select").count(), 2);
        await selectTab(session.name);
        assert.equal(await page.locator("#prompt").inputValue(), "First session draft");
        await until(() => page.locator("#session-status").textContent().then((text) => text === "READY"), "first tab ready again");
        if (mobile) await selectTab(second.name);
        else await page.locator("#session-tabs .session-tab-select").first().press("ArrowRight");
        assert.equal(await page.locator("#prompt").inputValue(), "Second session draft");
        await until(() => page.locator("#session-status").textContent().then((text) => text === "READY"), "second tab ready again");
        second.catalog = [...models, { provider: "fixture", id: "latest", name: "Latest catalog model" }];
        await openSidebar(); await page.locator("#refresh-sessions").click();
        await until(() => calls.some((call) => call.id === second.id && call.command?.type === "get_available_models" && call.command.refresh === true), "Refresh requests current remote catalog");
        await until(() => page.locator("#model").textContent().then((text) => text.includes("Latest catalog model")), "latest model appears");
        if (label === "mobile") await page.locator("#close-drawer").click();
        await drawerClosed();
        if (label === "mobile") await page.waitForFunction(() => document.getElementById("sidebar").getBoundingClientRect().right <= 0);
        await noOverflow(page);
        await page.screenshot({ path: join(output, `pi-session-tabs-${label}.png`) });
        const before = creations();
        await closeTab(second.name);
        assert.ok(sessions.has(second.id), "closing tab leaves Pi running");
        assert.equal(await page.locator("#prompt").inputValue(), "First session draft");
        await openSidebar(); await projectRow(second.name).click();
        await drawerClosed();
        assert.equal(await page.locator("#prompt").inputValue(), "Second session draft");
        assert.equal(creations(), before, "reopening a tab reuses its session");
        assert.equal(calls.some((call) => call.id === second.id && call.method === "DELETE"), false);
        await openSidebar();
        assert.equal(await page.getByRole("button", { name: /Move to folder:/ }).count(), 0);
        const archiveFirst = projects.getByRole("button", { name: `Archive session: ${session.name}`, exact: true });
        await archiveFirst.focus(); await archiveFirst.click();
        await page.locator("#cancel-end").click();
        assert.ok(sessions.has(session.id), "cancel keeps the target alive");
        await openSidebar(); await archiveFirst.focus(); await archiveFirst.click();
        await page.locator("#confirm-end").click();
        await until(() => !sessions.has(session.id), "background session archived");
        assert.equal(await page.locator("#prompt").inputValue(), "Second session draft", "archiving background row preserves selected draft");
        const savedOnly = { ...session, id: randomUUID(), nativeSessionId: randomUUID(), name: `${label} saved history`, modifiedAt: new Date().toISOString() };
        saved.set(savedOnly.nativeSessionId, savedOnly);
        await openSidebar(); await page.locator("#refresh-sessions").click();
        const archiveSaved = page.getByRole("button", { name: `Archive session: ${savedOnly.name}`, exact: true });
        await archiveSaved.waitFor(); await archiveSaved.focus(); await archiveSaved.click();
        const beforeHistoryArchive = creations();
        await page.locator("#confirm-end").click();
        await until(() => archived.has(savedOnly.nativeSessionId), "saved history archived directly");
        assert.equal(creations(), beforeHistoryArchive, "archiving saved history never creates a process");
        await openSidebar(); await page.locator(".archived-sessions > summary").click();
        const savedRow = page.locator(".archived-sessions .session-row").filter({ hasText: savedOnly.name });
        const togglePin = async (name) => {
          const pin = savedRow.getByRole("button", { name });
          await pin.focus(); await pin.click();
        };
        await togglePin(/^Pin session/);
        const purge = savedRow.getByRole("button", { name: /^Delete permanently/ });
        await until(() => purge.isDisabled(), "pinned archive is protected");
        await togglePin(/^Unpin session/);
        await until(() => purge.isEnabled(), "unpinned archive can be deleted");
        await purge.focus(); await purge.click(); await page.locator("#cancel-end").click();
        assert.ok(saved.has(savedOnly.nativeSessionId), "cancelling purge preserves history");
        await openSidebar(); await purge.focus(); await purge.click(); await page.locator("#confirm-end").click();
        await until(() => !saved.has(savedOnly.nativeSessionId), "confirmed purge removes saved history");
        await savedRow.waitFor({ state: "detached" });
        assert.equal(directoryBrowseCalls, 0);
        await closeTab(second.name);
        assert.equal(await page.locator("#session-tabs .session-tab").count(), 0);
        assert.equal(await page.locator("#prompt").inputValue(), "");
        assert.deepEqual(errors, [], "no JS or CSP errors");
        console.log(`${label}: PASS session folder picker, collapsed-folder +, no directory browsing, sidebar archive/cancel/history, tabs/drafts/catalogs, overflow`);
        continue;
      }
      // Folder paths nest rows, and collapsed previews escape the scroll container.
      await openSidebar();

      await until(() => page.locator(".session-folder .session-folder .session-item").filter({ hasText: session.name }).count().then((count) => count === 1), "folder write reflected in sidebar");
      assert.equal(serverFolders.get(session.nativeSessionId), "Work/Agentbox");
      const workFolder = page.locator('.session-folder[data-folder-path="Work"]');
      await workFolder.locator(":scope > summary").press("Enter");
      await page.waitForTimeout(1700); // A session poll must preserve the collapsed state.
      assert.equal(await workFolder.getAttribute("open"), null);
      await workFolder.locator(":scope > summary").press("Enter");
      assert.notEqual(await workFolder.getAttribute("open"), null);
      if (label === "desktop") {
        const row = () => projectRow(session.name);
        await row().dragTo(workFolder.locator(":scope > summary"));
        await until(() => serverFolders.get(session.nativeSessionId) === "Work", "drag moves into parent folder");
        await page.waitForTimeout(100);
        await row().dragTo(projects.locator('.session-folder[data-folder-path=""] > summary'));
        await until(() => serverFolders.get(session.nativeSessionId) === "", "drop into Ungrouped persists removal");
        await until(() => page.locator('.session-folder[data-folder-path=""] .session-item').filter({ hasText: session.name }).count().then((count) => count === 1), "session appears under Ungrouped");
        serverFolders.set(session.nativeSessionId, "Work/Agentbox");
        await page.locator("#refresh-sessions").click();
        await until(() => page.locator('.session-folder[data-folder-path="Work/Agentbox"] .session-item').count().then((count) => count === 1), "restore nested folder");
      }
      const legacyContext = () => browser.newContext({ storageState: { cookies: [], origins: [{ origin, localStorage: [
        { name: "agentbox.pi.clear-folder-structure.v1", value: "done" },
        { name: "agentbox.pi.session-folders.v1", value: JSON.stringify([[JSON.stringify(["default", session.nativeSessionId]), "Stale/local"]]) },
      ] }] } });
      const otherDevice = await legacyContext();
      try {
        const otherPage = await otherDevice.newPage();
        await otherPage.goto(origin); await login(otherPage);
        await until(() => otherPage.locator(".session-folder .session-folder .session-item").filter({ hasText: session.name }).count().then((count) => count === 1), "fresh browser loads server folders");
        assert.equal(await otherPage.evaluate(() => localStorage.getItem("agentbox.pi.session-folders.v1")), "[]", "existing server folder wins and removes migrated local entry");
      } finally { await otherDevice.close(); }
      if (label === "desktop") {
        await page.locator('.session-folder[data-folder-path="Work"] > summary').click();
        await page.locator("#sidebar-resizer").press("Home");
        const row = page.locator(".recents-list .session-item").filter({ hasText: session.name });
        await row.hover();
        assert.equal(await page.locator("#session-preview").isVisible(), true);
        assert.ok((await page.locator("#session-preview").textContent()).includes(session.name));
        await page.locator("#sidebar-resizer").press("ArrowRight");
        await page.locator('.session-folder[data-folder-path="Work"] > summary').click();
      }
      const originalName = session.name;
      page.once("dialog", (dialog) => dialog.accept(`${originalName} renamed`));
      const rename = name => projects.getByRole("button", { name: `Rename session: ${name}`, exact: true });
      await rename(originalName).focus();
      await rename(originalName).click();
      await until(() => session.name === `${originalName} renamed`, "native rename received");
      await until(() => rename(session.name).isEnabled(), "rename finished");
      page.once("dialog", (dialog) => dialog.accept(originalName));
      await rename(session.name).focus();
      await rename(session.name).click();
      await until(() => session.name === originalName, "original name restored");
      await openSidebar();
      assert.equal(await page.locator('.session-folder[data-folder-path=""] > summary .folder-delete').count(), 0, "Ungrouped has no delete control");
      assert.equal(serverFolders.get(session.nativeSessionId), "Work/Agentbox");
      await page.getByRole("button", { name: "Delete folder Work", exact: true }).click();
      assert.equal(await page.locator("#delete-folder-dialog").isVisible(), true);
      assert.equal(await page.locator("#delete-folder-description").textContent(), "default / Work");
      await page.locator("#cancel-delete-folder").click();
      assert.equal(await page.locator("#delete-folder-dialog").isVisible(), false);
      assert.equal(serverFolders.get(session.nativeSessionId), "Work/Agentbox", "cancel keeps nested assignment");
      await openSidebar();
      await page.getByRole("button", { name: "Delete folder Work", exact: true }).click();
      await page.locator("#confirm-delete-folder").click();
      await until(() => serverFolders.get(session.nativeSessionId) === "", "delete folder ungroups nested assignment");
      await until(() => page.locator('.session-folder[data-folder-path]:not([data-folder-path=""])').count().then((count) => count === 0), "deleted folder leaves the tree");
      assert.equal(await page.locator('.session-folder[data-folder-path=""] .session-item').filter({ hasText: session.name }).count(), 1);
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.pinned-folders.v1")), null, "delete clears matching pinned labels");
      assert.match(await page.locator("#notice-text").textContent(), /Deleted folder Work/);
      assert.equal(await page.locator("#notice").isVisible(), true);
      serverFolders.set(session.nativeSessionId, "");
      await openSidebar(); await page.locator("#refresh-sessions").click();
      await until(() => page.locator('.session-folder[data-folder-path]:not([data-folder-path=""])').count().then((count) => count === 0), "server folder removed");
      assert.equal(await page.locator('.session-folder[data-folder-path=""] .session-item').filter({ hasText: session.name }).count(), 1);
      assert.equal(serverFolders.get(session.nativeSessionId), "");
      const legacyDevice = await legacyContext();
      try {
        const legacyPage = await legacyDevice.newPage();
        await legacyPage.goto(origin); await login(legacyPage);
        await until(() => legacyPage.evaluate(() => localStorage.getItem("agentbox.pi.session-folders.v1") === "[]"), "legacy migration respects server ungrouping");
        assert.equal(serverFolders.get(session.nativeSessionId), "");
        assert.equal(await legacyPage.locator('.session-folder[data-folder-path]:not([data-folder-path=""])').count(), 0);
      } finally { await legacyDevice.close(); }
      await projectRow(session.name).click();
      await drawerClosed();
      // Composer sizes work on desktop and mobile without losing the draft.
      const promptHeight = () => page.locator("#prompt").evaluate(node => node.offsetHeight);
      assert.equal(await promptHeight(), 44);
      await page.locator("#expand-prompt").click();
      assert.equal(await page.locator("#expand-prompt").getAttribute("aria-expanded"), "true");
      assert.ok(await promptHeight() > 100);
      await page.evaluate(() => {
        const spacer = document.createElement("div");
        spacer.id = "composer-scroll-fixture"; spacer.style.height = "3000px";
        document.querySelector("#messages").append(spacer);
        const conversation = document.querySelector("#conversation");
        conversation.scrollTop = conversation.scrollHeight;
      });
      await page.waitForTimeout(100);
      await page.locator("#conversation").evaluate(node => { node.scrollTop -= 700; });
      await page.waitForFunction(() => document.querySelector(".compose-area").classList.contains("compact"));
      assert.equal(await promptHeight(), 40);
      assert.equal(await page.locator("#send").isVisible(), true);
      assert.equal(await page.locator("#model").isVisible(), false);
      assert.equal(await page.locator("#prompt").inputValue(), "Draft while syncing");
      await page.waitForTimeout(100);
      assert.equal(await promptHeight(), 40, "resizing must not toggle the composer back open");
      await noOverflow(page);
      const jump = await page.locator("#jump-latest").boundingBox();
      const compose = await page.locator(".compose-area").boundingBox();
      assert.ok(jump && jump.y + jump.height <= compose.y, "jump button stays above composer");
      await page.locator("#prompt").click();
      assert.ok(await promptHeight() > 100, "editing restores the expanded size");
      await page.locator("#expand-prompt").click();
      assert.equal(await promptHeight(), 44);
      await page.locator("#conversation").evaluate(node => { node.scrollTop -= 100; });
      await page.waitForFunction(() => document.querySelector(".compose-area").classList.contains("compact"));
      await page.locator("#jump-latest").click();
      assert.equal(await promptHeight(), 44);
      await page.evaluate(() => document.querySelector("#composer-scroll-fixture").remove());
      assert.equal(await page.locator("#prompt").inputValue(), "Draft while syncing");
      assert.equal(await page.locator("#auto-mode").getAttribute("aria-pressed"), "false");
      await clickAction("auto-mode");
      await until(() => page.locator("#auto-mode").getAttribute("aria-pressed").then((value) => value === "true"), "auto on confirmed");
      await until(() => page.locator("#auto-mode").isEnabled(), "auto toggle ready");
      await clickAction("auto-mode");
      await until(() => page.locator("#auto-mode").getAttribute("aria-pressed").then((value) => value === "false"), "auto off confirmed");
      assert.deepEqual(calls.filter((call) => call.id === session.id && call.auto).map((call) => call.auto.enabled), [true, false]);
      // Global preferences remain accessible while session changes are locked.
      const assertSessionSettingsLocked = async () => {
        await openSidebar(); await page.locator("#settings").click();
        await page.locator("#settings-dialog").waitFor();
        assert.equal(await page.locator("#conversation-settings").isVisible(), false);
        await page.locator("#close-settings").click();
      };
      const openSettings = async () => {
        // Deliver saved defaults metadata before opening; opening itself must not
        // dispatch a status command or wait for any authorization prompt.
        const refreshed = page.waitForResponse((response) => response.request().method() === "GET"
          && new URL(response.url()).pathname === `/v1/sessions/${session.id}`);
        emit(session, { type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-default-model", statusText: "updated" });
        await (await refreshed).finished();
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (label === "mobile") await page.locator("#open-drawer").click();
        await page.locator("#settings").click();
        await page.locator("#settings-dialog").waitFor();
      };
      assert.equal(await page.locator("#fast-mode").getAttribute("aria-pressed"), "false");
      assert.match(await page.locator("#fast-mode-cost").textContent(), /extra cost/);
      session.holdFast = true;
      await clickAction("fast-mode");
      await until(() => Boolean(session.releaseFast), "fast command pending");
      assert.equal(await page.locator("#fast-mode").getAttribute("aria-pressed"), "false", "no optimistic enable");
      assert.equal(await page.locator("#fast-mode").isDisabled(), true, "no concurrent fast command");
      session.holdFast = false; session.releaseFast();
      await until(() => page.locator("#settings").isEnabled(), "fast command settled");
      await until(() => page.locator("#fast-mode").getAttribute("aria-pressed").then((value) => value === "true"), "metadata confirms fast on");
      await openSidebar(); await page.locator("#new-session").click();
      await page.locator("#new-name").fill(`${label} fast isolation`);
      await page.locator("#create-session").click();
      await until(() => page.locator("#session-title").textContent().then((text) => text === `${label} fast isolation`), "B selected");
      await until(() => page.locator("#fast-mode").isEnabled(), "B fast ready without Settings");
      assert.equal(await page.locator("#fast-mode").getAttribute("aria-pressed"), "false", "A on does not enable B");
      await openSidebar();
      await projectRow(session.name).click();
      await until(() => page.locator("#session-title").textContent().then((text) => text === session.name), "A selected");
      await until(() => page.locator("#fast-mode").isEnabled(), "A restored");
      assert.equal(await page.locator("#fast-mode").getAttribute("aria-pressed"), "true", "returning to A retains on");
      await clickAction("fast-mode");
      await until(() => page.locator("#settings").isEnabled(), "fast off settled");
      await until(() => page.locator("#fast-mode").isEnabled(), "fast metadata refreshed");
      assert.equal(await page.locator("#fast-mode").getAttribute("aria-pressed"), "false");
      assert.equal(await page.locator("#prompt").inputValue(), "Draft while syncing", "fast preserves draft");
      // A successful prompt response alone must not enable priority billing.
      session.ignoreFast = true;
      await clickAction("fast-mode");
      await until(() => page.locator("#settings").isEnabled(), "ignored fast command settled");
      await until(() => page.locator("#fast-mode").isEnabled(), "ignored fast metadata refreshed");
      assert.equal(await page.locator("#fast-mode").getAttribute("aria-pressed"), "false");
      session.ignoreFast = false;
      for (const [value, text] of [[null, "Fast: unknown"], [{ available: false, enabled: false }, "Fast: unavailable"]]) {
        session.fastMode = value;
        emit(session, { type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-fast", statusText: "untrusted" });
        await until(() => page.locator("#fast-mode").textContent().then((actual) => actual === text), text);
        assert.equal(await page.locator("#fast-mode").isDisabled(), true);
      }
      session.fastMode = { available: true, enabled: false };
      emit(session, { type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-fast", statusText: JSON.stringify(session.fastMode) });
      await until(() => page.locator("#fast-mode").isEnabled(), "fast support restored");
      const defaultsOnOpen = calls.filter((call) => call.command?.message?.startsWith("/agentbox-defaults")).length;
      await openSettings();
      await until(() => page.locator("#save-defaults").isEnabled(), "settings ready without a defaults prompt");
      assert.equal(await page.locator("#settings-dialog").isVisible(), true);
      assert.equal(calls.filter((call) => call.command?.message?.startsWith("/agentbox-defaults")).length, defaultsOnOpen);
      assert.equal(await page.locator("#default-thinking").inputValue(), "high");
      assert.equal(await page.locator("#default-auto").inputValue(), "off");
      assert.equal(await page.locator("#default-model").inputValue(), "fixture/pi-reasoning");
      assert.equal(await page.locator("#settings-dialog #fast-mode").count(), 0);
      const rows = page.locator("#model-visibility-list label");
      await rows.filter({ hasText: "Pi Reasoning" }).locator("input").uncheck();
      assert.equal(await page.locator("#model option").filter({ hasText: "Pi Reasoning" }).count(), 0);
      await rows.filter({ hasText: "Pi Fast" }).locator("input").uncheck();
      assert.equal(await page.locator("#model option").filter({ hasText: "Pi Fast" }).count(), 1, "current model remains visible");
      await page.locator("#model-visibility-search").fill("reasoning");
      assert.equal(await rows.count(), 1, "model visibility is searchable");
      await page.locator("#hide-profile-section").check();
      assert.equal(await page.locator("#profile-section").isVisible(), false);
      assert.equal(await page.locator("#profile-filter").inputValue(), "");
      const preferences = await page.evaluate(() => ({ models: JSON.parse(localStorage.getItem("agentbox.pi.hidden-models.v1")), profile: localStorage.getItem("agentbox.pi.hide-profile.v1") }));
      assert.equal(preferences.models.length, 2); assert.equal(preferences.profile, "true");
      await page.locator("#close-settings").click(); await openSettings();
      assert.equal(await rows.filter({ hasText: "Pi Reasoning" }).locator("input").isChecked(), false);
      await page.locator("#show-all-models").click();
      assert.equal(await page.locator("#model option").count(), 2);
      await page.locator("#hide-profile-section").uncheck();
      await page.locator("#close-settings").click();
      assert.equal(await page.locator(".brand-mark").evaluate(node => node.offsetWidth), 24);
      const originalModel = structuredClone(session.model), originalAuto = structuredClone(session.autoMode);
      await page.locator("#prompt").fill("Keep my settings draft");
      await page.locator("#image-files").setInputFiles({ name: "settings-draft.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ1sAAAAASUVORK5CYII=", "base64") });
      await page.locator(".attachment img").waitFor();
      await openSettings();
      await until(() => page.locator("#save-defaults").isEnabled(), "defaults command discovered");
      await page.locator("#default-model").selectOption(`${originalModel.provider}/${originalModel.id}`);
      await page.locator("#default-thinking").selectOption("max");
      session.holdDefaults = true;
      await page.locator("#save-defaults").click();
      await until(() => session.releaseDefaults, "defaults prompt in flight");
      for (const id of ["model", "auto-mode", "fast-mode", "send"]) assert.equal(await page.locator(`#${id}`).isDisabled(), true, `${id} is locked while saving defaults`);
      const defaultsSent = calls.filter((call) => call.command?.message?.startsWith("/agentbox-defaults")).length;
      await assertSessionSettingsLocked();
      assert.equal(calls.filter((call) => call.command?.message?.startsWith("/agentbox-defaults")).length, defaultsSent);
      session.holdDefaults = false; session.releaseDefaults();
      await until(() => session.defaultModel, "default model saved");
      assert.deepEqual(session.defaultModel, originalModel);
      assert.equal(session.defaultThinking, "max");
      assert.equal(session.defaultAuto, false);
      assert.equal(calls.filter((call) => call.command?.message?.startsWith("/agentbox-defaults")).length, defaultsOnOpen + 1, "one save sends only one command");
      await openSettings();
      await page.locator("#default-model").selectOption("fixture/pi-reasoning");
      await page.locator("#default-thinking").selectOption("low");
      await page.locator("#default-auto").selectOption("on");
      await page.locator("#save-defaults").click();
      await page.locator(".approval").waitFor();
      assert.equal(await page.locator("#settings-dialog").isVisible(), false, "modal does not obscure confirmation");
      await assertSessionSettingsLocked();
      await page.locator(".approval button", { hasText: "Decline" }).click();
      await until(() => session.pendingUi.length === 0, "auto declined");
      assert.equal(session.defaultAuto, false);
      assert.deepEqual(session.defaultModel, originalModel, "declining saves no model change");
      assert.equal(session.defaultThinking, "max", "declining saves no thinking change");
      await openSettings();
      await page.locator("#default-auto").selectOption("on");
      await page.locator("#save-defaults").click();
      await page.locator(".approval .approve").click();
      await until(() => session.defaultAuto === true, "default auto confirmed");
      await openSettings();
      assert.equal(await page.locator("#default-auto").inputValue(), "on", "saved true initializes as on");
      await page.locator("#default-auto").selectOption("off");
      await page.locator("#save-defaults").click();
      await until(() => session.defaultAuto === false, "default auto off");
      session.legacyDefaults = true;
      await openSettings();
      assert.equal(await page.locator("#default-auto").inputValue(), "", "legacy metadata does not imply off");
      assert.equal(await page.locator("#save-defaults").isDisabled(), true);
      await page.locator("#close-settings").click();
      session.legacyDefaults = false;
      assert.deepEqual(session.model, originalModel); assert.deepEqual(session.autoMode, originalAuto);
      assert.equal(session.streaming, false); assert.equal(session.messages.length, 0);
      assert.equal(await page.locator("#prompt").inputValue(), "Keep my settings draft");
      assert.equal(await page.locator(".attachment img").count(), 1, "settings preserves draft attachments");
      await openSettings();
      await until(() => page.locator("#show-subagent-cap").isEnabled(), "subagent command discovered");
      const subagentCalls = () => calls.filter((call) => call.id === session.id && call.command?.message?.startsWith("/agentbox-subagents"));
      for (const value of ["", "0", "-1", "1.5", "9007199254740992"]) {
        await page.locator("#subagent-cap").fill(value);
        await page.locator("#save-subagent-cap").click();
        assert.equal(subagentCalls().length, 0, "invalid cap never dispatched");
      }
      await page.locator("#subagent-cap").fill("2");
      session.holdSubagents = true;
      await page.locator("#save-subagent-cap").click();
      await until(() => session.releaseSubagents, "subagent setting in flight");
      for (const id of ["model", "auto-mode", "fast-mode", "send"]) assert.equal(await page.locator(`#${id}`).isDisabled(), true);
      await assertSessionSettingsLocked();
      session.holdSubagents = false; session.releaseSubagents();
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Subagent concurrency: 2")), "cap result notification");
      await openSettings();
      await page.locator("#show-subagent-cap").click();
      await until(() => subagentCalls().length === 2, "status dispatched without arguments");
      assert.equal(subagentCalls()[1].command.message, "/agentbox-subagents");
      await openSettings();
      await page.locator("#subagent-cap").fill("9");
      await page.locator("#save-subagent-cap").click();
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("exceeds managed ceiling")), "backend ceiling rejection visible");
      assert.equal(session.subagentCap, 2);
      await openSettings();
      await page.locator("#reset-subagent-cap").click();
      await until(() => session.subagentCap === 4, "managed default restored");
      assert.equal(subagentCalls()[3].command.message, "/agentbox-subagents reset");
      await openSettings();
      session.streaming = true; emit(session, { type: "agent_start" });
      await until(() => page.locator("#show-subagent-cap").isDisabled(), "subagent controls lock when session starts running");
      await page.locator("#show-subagent-cap").evaluate((button) => button.dispatchEvent(new MouseEvent("click")));
      assert.equal(subagentCalls().length, 4, "idle guard also protects dispatched events");
      session.streaming = false; emit(session, { type: "agent_end" });
      await page.locator("#close-settings").click();
      assert.equal(await page.locator("#prompt").inputValue(), "Keep my settings draft");
      assert.equal(await page.locator(".attachment img").count(), 1);
      assert.equal(session.streaming, false); assert.equal(session.messages.length, 0);
      await page.locator(".attachment button").click();
      await page.locator("#prompt").fill("");
      await page.locator("#dismiss-notice").click();
      if (process.env.SETTINGS_ONLY === "1") {
        // Dedicated fast regression path, independent of the transcript scenarios.
        const refreshCatalog = async () => {
          await openSidebar(); await page.locator("#refresh-sessions").click();
          if (label === "mobile") await page.locator("#close-drawer").click();
        };
        await openSettings();
        session.nativeSessionId = randomUUID();
        emit(session, { type: "supervisor", event: "conversation_changed", nativeSessionId: session.nativeSessionId });
        await page.locator("#conversation-settings").waitFor({ state: "hidden" });
        await page.locator("#close-settings").click();
        const beforeStale = subagentCalls().length;
        await page.locator("#reset-subagent-cap").evaluate((button) => button.dispatchEvent(new MouseEvent("click")));
        assert.equal(subagentCalls().length, beforeStale, "stale modal cannot target replacement branch");
        session.noDefaults = true; await refreshCatalog(); await openSettings();
        await until(() => page.locator("#show-subagent-cap").isEnabled(), "subagents supported independently of defaults");
        assert.equal(await page.locator("#save-defaults").isDisabled(), true);
        await page.locator("#close-settings").click();
        session.noSubagents = true; await refreshCatalog(); await openSettings();
        await until(() => page.locator("#settings-help").textContent().then((text) => text.includes("Defaults unavailable")), "old extension fails closed");
        for (const id of ["save-defaults", "default-model", "default-thinking", "default-auto"]) assert.equal(await page.locator(`#${id}`).isDisabled(), true);
        await until(() => page.locator("#subagent-help").textContent().then((text) => text.includes("does not register")), "unsupported subagents fail closed");
        const beforeUnsupported = subagentCalls().length;
        for (const id of ["save-subagent-cap", "reset-subagent-cap", "show-subagent-cap"]) {
          assert.equal(await page.locator(`#${id}`).isDisabled(), true);
          await page.locator(`#${id}`).evaluate((button) => button.dispatchEvent(new MouseEvent("click")));
        }
        assert.equal(subagentCalls().length, beforeUnsupported);
        await page.locator("#settings-dialog").press("Escape");
        assert.equal(await page.locator("#settings-dialog").isVisible(), false);
        session.noDefaults = false; await refreshCatalog(); await openSettings();
        await until(() => page.locator("#save-defaults").isEnabled(), "discovery retried");
        session.rejectDefaults = true;
        const beforeFailure = calls.filter((call) => call.id === session.id && call.command?.type === "prompt").length;
        await page.locator("#save-defaults").click();
        await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Defaults prompt forbidden")), "permission error visible");
        await assertSessionSettingsLocked();
        await page.waitForTimeout(300);
        assert.equal(calls.filter((call) => call.id === session.id && call.command?.type === "prompt").length, beforeFailure + 1, "failed settings is not retried");
        await noOverflow(page);
        assert.deepEqual(errors, [], "No browser JS or CSP errors");
        console.log(`${label}: PASS settings/defaults and subagent cap/status/reset/validation/ceiling/idle/replacement commands, current state/draft preservation, native guards, locks, confirmation/decline, unsupported command, discovery retry, forbidden/no retry, Escape`);
        continue;
      }
      const promptCalls = () => calls.filter((call) => call.id === session.id && call.command?.type === "prompt").length;
      const promptsBeforeCompletion = promptCalls();
      await page.locator("#prompt").fill("/ar");
      await until(() => page.locator(".command-option strong").evaluateAll((nodes) => nodes.some((node) => node.textContent === "/archive")), "local /archive suggestion");
      await page.locator("#prompt").fill("/aut");
      await until(() => page.locator(".command-option").count().then((count) => count === 4), "slash commands loaded");
      await page.locator("#prompt").press("ArrowDown"); await page.locator("#prompt").press("ArrowDown");
      await page.locator("#prompt").press("Tab");
      assert.equal(await page.locator("#prompt").inputValue(), "/auto on ");
      assert.equal(await page.locator("#command-suggestions").isVisible(), false);
      assert.equal(promptCalls(), promptsBeforeCompletion, "completion does not execute a command");
      await page.locator("#prompt").fill("/"); await page.locator("#prompt").press("Escape");
      assert.equal(await page.locator("#command-suggestions").isVisible(), false);
      await page.locator("#prompt").fill("/skill:c");
      await page.locator(".command-option").click();
      assert.equal(await page.locator("#prompt").inputValue(), "/skill:commit ");
      assert.equal(calls.filter((call) => call.id === session.id && call.command?.type === "get_commands").length, 1, "command catalog is cached for the selected session");
      assert.equal(promptCalls(), promptsBeforeCompletion);
      await noOverflow(page);

      // /download is local even though the fixture's Pi command catalog omits it.
      const downloadCalls = () => calls.filter((call) => call.id === session.id && call.download);
      const modelOrShellCalls = () => calls.filter((call) => call.id === session.id && ["prompt", "bash"].includes(call.command?.type)).length;
      const beforeDownloadCommands = modelOrShellCalls();
      await page.locator("#prompt").fill("/down");
      await until(() => page.locator(".command-option strong").evaluateAll((nodes) => nodes.some((node) => node.textContent === "/download")), "local /download suggestion without Pi registration");
      await page.locator("#prompt").press("Tab");
      assert.equal(await page.locator("#prompt").inputValue(), "/download ");
      assert.equal(downloadCalls().length, 0, "completion does not download");
      const downloadDraft = `/download ${downloadPath}`;
      await page.locator("#prompt").fill(downloadDraft);
      const filePromise = page.waitForEvent("download");
      await page.locator("#prompt").press("Enter");
      const file = await filePromise;
      assert.equal(file.suggestedFilename(), "smoke result.bin");
      assert.deepEqual(await readFile(await file.path()), downloadBytes, "binary file bytes survive JSON/base64 and browser download");
      await file.delete();
      await until(() => page.locator("#prompt").inputValue().then((value) => value === ""), "successful local download clears unchanged draft");
      assert.equal(downloadCalls().length, 1);
      for (const invalid of ["/download", "/download relative.bin", '/download "/workspace/unclosed', "/download /workspace/project/"]) {
        await page.locator("#prompt").fill(invalid);
        // Bare /download first offers completion; dismiss it to submit usage.
        await page.locator("#prompt").press("Escape");
        await page.locator("#prompt").press("Enter");
        await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Usage: /download")), "invalid local download shows usage");
        assert.equal(await page.locator("#prompt").inputValue(), invalid, "invalid download retains draft");
        assert.equal(downloadCalls().length, 1, "invalid download never calls the API");
      }
      session.failDownload = true;
      await page.locator("#prompt").fill(downloadDraft);
      await page.locator("#prompt").press("Enter");
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Fixture download failed")), "download API failure is visible");
      assert.equal(await page.locator("#prompt").inputValue(), downloadDraft, "failed download retains draft");
      assert.equal(downloadCalls().length, 2, "failed download is not retried");
      session.failDownload = false;
      session.holdDownload = true;
      const heldFilePromise = page.waitForEvent("download");
      await page.locator("#prompt").press("Enter");
      await until(() => Boolean(session.releaseDownload), "download reply held");
      await page.locator("#prompt").fill("Keep the draft edited during download");
      session.holdDownload = false; session.releaseDownload();
      const heldFile = await heldFilePromise;
      assert.deepEqual(await readFile(await heldFile.path()), downloadBytes);
      await heldFile.delete();
      assert.equal(await page.locator("#prompt").inputValue(), "Keep the draft edited during download", "late successful download preserves edited draft");
      assert.equal(downloadCalls().length, 3);
      assert.equal(modelOrShellCalls(), beforeDownloadCommands, "local downloads, including invalid and failed attempts, never prompt the model or run bash");
      // Preview uses the same authenticated file read, never the managed browser.
      const previewFile = async (path) => {
        page.once("dialog", (dialog) => dialog.accept(path));
        await clickAction("open-file");
        await page.locator('#context-pane[data-mode="workspace-file"]').waitFor();
        await until(() => page.locator("#download-context-file").isEnabled(), "workspace preview loaded");
      };
      complete(session, { role: "assistant", content: [{ type: "text", text: "[Preview report](/workspace/project/preview.md)" }], timestamp: ++tick });
      const fileLink = page.getByRole("button", { name: "Preview Preview report", exact: true });
      await fileLink.click();
      await page.locator("#context-pane-body h1").waitFor();
      assert.equal(await page.locator("#context-pane-body h1").textContent(), "Preview heading");
      assert.equal(await page.locator("dialog:modal").count(), 0, "file links open a nonmodal right pane");
      assert.equal(await page.locator("#context-pane-path").getAttribute("title"), "/workspace/project/preview.md");
      const readsBeforeSave = downloadCalls().length;
      if (label === "desktop") {
        await page.locator("#prompt").fill("Still editing alongside the preview");
        assert.equal(await page.locator("#prompt").inputValue(), "Still editing alongside the preview");
      }
      const previewDownloadPromise = page.waitForEvent("download");
      await page.locator("#download-context-file").click();
      const previewDownload = await previewDownloadPromise;
      assert.equal(previewDownload.suggestedFilename(), "preview.md");
      await previewDownload.delete();
      assert.equal(downloadCalls().length, readsBeforeSave, "pane download saves fetched bytes without another read");
      await noOverflow(page); await page.locator("#close-context-pane").click();
      await previewFile("/workspace/project/preview.html");
      assert.ok((await page.locator("#context-pane-body pre").textContent()).includes("<script>"));
      assert.equal(await page.evaluate(() => window.previewExecuted), undefined);
      assert.equal(await page.locator("#context-pane-body script").count(), 0);
      await page.keyboard.press("Escape");
      await until(() => page.locator("#context-pane-body").textContent().then((text) => text === ""), "escape disposes preview");
      assert.equal(await page.locator("#download-context-file").isVisible(), false);
      const imagePath = "/workspace/project/preview.png";
      const imageWrite = { type: "toolCall", id: `preview-image-${label}`, name: "write", arguments: { path: imagePath } };
      const readsBeforeImage = downloadCalls().length;
      complete(session, { role: "assistant", content: [imageWrite], timestamp: ++tick });
      complete(session, { role: "toolResult", toolCallId: imageWrite.id, toolName: "write", content: [{ type: "text", text: "Image written" }], timestamp: ++tick });
      const editedImage = page.locator(".changes-card").getByRole("button", { name: imagePath, exact: true });
      await editedImage.waitFor();
      assert.equal(downloadCalls().length, readsBeforeImage, "rendering an Edited files card does not fetch images");
      await editedImage.click();
      await page.locator('#context-pane[data-mode="workspace-file"]').waitFor();
      await until(() => page.locator("#context-pane-body img").evaluate((img) => img.complete && img.naturalWidth === 1), "edited blob image loads under CSP");
      assert.equal(downloadCalls().length, readsBeforeImage + 1);
      assert.equal(await page.locator("#copy-context-file").isVisible(), false);
      assert.equal(await page.locator("#download-context-file").isEnabled(), true);
      await noOverflow(page); await page.locator("#close-context-pane").click();
      await previewFile(downloadPath);
      assert.ok((await page.locator("#context-pane-body").textContent()).includes("unsupported binary"));
      await page.locator("#close-context-pane").click();
      session.holdDownload = true; session.releaseDownload = null;
      await fileLink.click();
      await until(() => Boolean(session.releaseDownload), "preview read held");
      assert.equal(await page.locator("#download-context-file").isDisabled(), true, "no download before file arrives");
      await page.locator("#close-context-pane").click();
      session.holdDownload = false; session.releaseDownload();
      await until(() => page.locator("#open-file").isEnabled(), "closed preview request settled");
      assert.equal(await page.locator("#context-pane").isVisible(), false, "late reads do not reopen a closed pane");
      assert.equal(await page.locator("#download-context-file").isVisible(), false);
      assert.equal(modelOrShellCalls(), beforeDownloadCommands, "file previews never prompt the model or run bash");
      console.log(`${label}: PASS nonmodal file-link previews, toolbar download, source/image/binary, close/escape and late-read cancellation`);
      await page.locator("#prompt").fill("");
      session.autoMode = null;
      emit(session, { type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-auto", statusText: "" });
      await until(() => page.locator("#auto-mode").textContent().then((text) => text === "Auto: unknown"), "legacy session mode is not misreported as off");
      assert.equal(await page.locator("#auto-mode").isDisabled(), true);
      await page.locator("#prompt").fill("/auto off "); await page.locator("#prompt").press("Enter");
      assert.ok((await page.locator("#notice-text").textContent()).includes("Nothing was sent to the model"));
      assert.equal(promptCalls(), promptsBeforeCompletion);
      session.autoMode = { available: true, enabled: false };
      emit(session, { type: "extension_ui_request", method: "setStatus", statusKey: "agentbox-auto", statusText: JSON.stringify(session.autoMode) });
      await until(() => page.locator("#auto-mode").textContent().then((text) => text === "Auto: off"), "policy support restored");
      await page.locator("#prompt").fill("");
      await page.locator("#model").selectOption(JSON.stringify(["fixture", "pi-reasoning"]));
      await until(() => page.locator("#model").inputValue().then((value) => value.includes("pi-reasoning")), "model switched");
      await until(() => session.model.id === "pi-reasoning", "model RPC");
      const thinking = page.locator("#thinking-level");
      await until(() => thinking.isEnabled(), "thinking discovery");
      assert.deepEqual(await thinking.locator("option").evaluateAll((nodes) => nodes.map((node) => node.value)), availableThinking(session));
      await thinking.selectOption("max");
      await until(() => thinking.inputValue().then((value) => value === "max"), "thinking level confirmed from Pi state");
      assert.equal(session.thinkingLevel, "max");
      assert.equal(calls.filter((call) => call.id === session.id && call.command?.type === "set_thinking_level").length, 1);
      session.rejectThinking = true;
      await thinking.selectOption("high");
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Fixture thinking rejection")), "thinking rejection reported");
      assert.equal(session.thinkingLevel, "max");
      await until(() => thinking.inputValue().then((value) => value === "max"), "rejected change retains confirmed thinking level");
      session.rejectThinking = false;

      const refreshThinking = async () => {
        await openSidebar(); await page.locator("#refresh-sessions").click();
        if (label === "mobile") await page.locator("#close-drawer").click();
      };
      session.denyThinking = true; await refreshThinking();
      await until(() => thinking.getAttribute("title").then((text) => text.includes("does not allow")), "forbidden thinking discovery is graceful");
      assert.equal(await thinking.isDisabled(), true);
      session.denyThinking = false; session.holdThinking = true; await refreshThinking();
      await until(() => Boolean(session.releaseThinking), "old-model thinking discovery held");
      await page.locator("#model").selectOption(JSON.stringify(["fixture", "pi-fast"]));
      await until(async () => await thinking.inputValue() === "off" && session.model.id === "pi-fast", "non-reasoning model clamps thinking to off");
      session.releaseThinking();
      await page.waitForTimeout(150);
      assert.deepEqual(await thinking.locator("option").evaluateAll((nodes) => nodes.map((node) => node.value)), ["off"], "late old-model levels are discarded");
      assert.equal(await thinking.isDisabled(), true);
      await page.locator("#model").selectOption(JSON.stringify(["fixture", "pi-reasoning"]));
      await until(() => thinking.isEnabled(), "thinking options follow the restored model");
      await thinking.selectOption("max");
      await until(() => thinking.inputValue().then((value) => value === "max"), "thinking restored");
      await noOverflow(page);

      // Let the model-change snapshot settle before measuring click-only traffic.
      await page.waitForTimeout(250);
      const healthyTraffic = traffic(session), healthyStream = [...session.clients][0];
      await page.locator("#prompt").fill("Keep this selected-session draft");
      for (let click = 0; click < 3; click++) {
        await openSidebar(); await projectRow(session.name).click();
        await drawerClosed();
        assert.equal(await page.locator("#model").inputValue(), JSON.stringify(["fixture", "pi-reasoning"]), "same-session click preserves model");
        assert.equal(await page.locator("#prompt").inputValue(), "Keep this selected-session draft");
        assert.equal(await page.locator("#session-status").textContent(), "READY");
      }
      await page.waitForTimeout(250);
      assert.deepEqual(traffic(session), healthyTraffic, "healthy same-session clicks send no snapshot/model RPCs, metadata reads, SSE connections, or creation POSTs");
      assert.deepEqual([...session.clients], [healthyStream], "same-session clicks keep the original stream open");

      session.catalog = [...models, { provider: "new-provider", id: "new-model", name: "New catalog model" }];
      // Replace the preview-only fixtures so streaming checks start with no completed responses.
      session.messages = [{ role: "user", content: [{ type: "text", text: "Snapshot-only fixture message" }], timestamp: ++tick }];
      await openSidebar(); await page.locator("#refresh-sessions").click();
      await until(() => page.locator("#messages").textContent().then((text) => text.includes("Snapshot-only fixture message")), "healthy Refresh fetches new snapshot without an SSE event");
      await page.waitForTimeout(250);
      assert.deepEqual(traffic(session), { ...healthyTraffic, metadata: healthyTraffic.metadata + 1, rpc: [...healthyTraffic.rpc, "get_messages", "get_state", "get_available_thinking_levels", "get_available_models"] }, "healthy Refresh fetches one snapshot and refreshes catalogs without a new stream");
      assert.equal(calls.filter((call) => call.id === session.id && call.command?.type === "get_available_models").at(-1).command.refresh, true);
      assert.deepEqual([...session.clients], [healthyStream], "Refresh keeps the original stream open");
      assert.ok((await page.locator("#model").textContent()).includes("New catalog model"), "Refresh discovers newly available providers");
      assert.equal(await page.locator("#prompt").inputValue(), "Keep this selected-session draft");
      assert.equal(await page.locator("#model").inputValue(), JSON.stringify(["fixture", "pi-reasoning"]));
      if (label === "mobile") await page.locator("#close-drawer").click();

      // Paste a real raster File through the browser's clipboard event path.
      await page.locator("#prompt").evaluate((input) => {
        const data = new DataTransfer();
        const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII="), (char) => char.charCodeAt(0));
        data.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      });
      await page.locator(".attachment img").waitFor();
      await page.locator("#prompt").fill("Inspect the project");
      await page.locator("#prompt").press("Shift+Enter"); await page.locator("#prompt").press("a");
      assert.equal(await page.locator("#prompt").inputValue(), "Inspect the project\na");
      await page.locator("#prompt").press("Enter");
      await until(() => session.streaming, "prompt accepted");
      await until(() => page.locator("#thinking-level").isDisabled(), "thinking changes disabled while agent is running");
      await until(() => page.locator("#prompt").inputValue().then((value) => value === ""), "accepted draft cleared");
      assert.equal(await page.locator("#notice").isVisible(), false, "successful prompts do not show an acceptance bar");
      assert.equal(calls.find((call) => call.id === session.id && call.command?.images).command.images[0].mimeType, "image/png");
      update(session, { type: "text_delta", contentIndex: 0, delta: "Inspecting " });
      await until(() => page.locator("#messages").textContent().then((text) => text.includes("Inspecting")), "first streaming delta");
      const streamingArticle = await page.locator("#messages .assistant").last().elementHandle();
      const userArticle = await page.locator("#messages .user").last().elementHandle();
      // A snapshot during a stream contains no partial; later deltas must still render.
      await until(() => calls.some((call) => call.id === session.id && call.command?.type === "get_messages"), "message snapshot");
      update(session, { type: "text_delta", contentIndex: 0, delta: "the repository." });
      await until(() => page.locator("#messages").textContent().then((text) => text.includes("Inspecting the repository.")), "continued streaming delta");
      assert.equal(session.messages.filter((message) => message.role === "assistant").length, 0);
      assert.ok(await streamingArticle.evaluate((node) => node.isConnected && node.textContent.includes("Inspecting the repository.")), "streaming updates preserve the article instead of replaying its entrance animation");
      assert.ok(await userArticle.evaluate((node) => node.isConnected), "history remains mounted during streaming");
      await page.locator("#send-mode").selectOption("followUp");
      await page.locator("#prompt").fill("Then check tests"); await page.locator("#prompt").press("Enter");
      await until(() => session.queued.length === 1, "follow-up queued");

      update(session, { type: "thinking_delta", contentIndex: 1, delta: "  " });
      await page.waitForTimeout(100);
      assert.equal(await page.locator(".thinking").count(), 0, "empty thinking is hidden");
      update(session, { type: "thinking_delta", contentIndex: 1, delta: "Check entry points and tests first." });
      await page.locator(".thinking").waitFor();
      await page.locator(".thinking summary").click();
      const thinkingPanel = await page.locator(".thinking").elementHandle();
      update(session, { type: "thinking_delta", contentIndex: 1, delta: " More reasoning." });
      await until(() => page.locator(".thinking").textContent().then((text) => text.includes("More reasoning.")), "thinking update");
      assert.ok(await thinkingPanel.evaluate((node) => node.isConnected && node.open), "thinking stays mounted and expanded across deltas");
      const tool = { type: "toolCall", id: `call-${label}`, name: "read", arguments: { path: "src/main.mjs" } };
      update(session, { type: "toolcall_start", contentIndex: 2, id: tool.id, toolName: tool.name });
      update(session, { type: "toolcall_end", contentIndex: 2, toolCall: tool });
      complete(session, { ...session.partial, content: [{ type: "text", text: "Inspecting the repository.\n\n```js\nconst safe = '<script>not HTML</script>';\n```" }, { type: "thinking", thinking: "Check entry points and tests first." }, tool], stopReason: "toolUse" });
      emit(session, { type: "tool_execution_start", toolCallId: tool.id, toolName: tool.name, args: tool.arguments });
      const approvalId = requestUi(session, { method: "confirm", title: "Allow reading the entry point?", message: "Pi wants to inspect src/main.mjs", timeout: 60_000 });
      await page.locator(".approval").waitFor();
      const readTool = page.locator(".tool-detail").filter({ has: page.locator(".tool-preview").filter({ hasText: /^src\/main\.mjs$/ }) });
      assert.equal(await readTool.locator(".tool-preview").textContent(), "src/main.mjs");
      assert.equal(await readTool.getAttribute("open"), null, "path is visible without expanding");
      await readTool.locator("summary").click();
      const toolPanel = await readTool.elementHandle();
      emit(session, { type: "tool_execution_update", toolCallId: tool.id, toolName: tool.name, partialResult: { content: [{ type: "text", text: "Reading entry point…" }] } });
      await until(() => readTool.textContent().then((text) => text.includes("Reading entry point…")), "tool progress update");
      assert.ok(await toolPanel.evaluate((node) => node.isConnected && node.open), "tool progress preserves the expanded panel");
      assert.equal(await page.locator("#composer").isVisible(), false);
      assert.equal(await page.locator(".activity").isVisible(), false);
      await noOverflow(page);
      await page.screenshot({ path: join(output, `pi-workspace-${label}.png`), fullPage: true });

      // Another browser must clear its approval when the first browser answers.
      const observer = await context.newPage(); watch(observer);
      await observer.goto(origin); await login(observer);
      if (label === "mobile") await observer.locator("#open-drawer").click();
      await observer.locator("#sessions > .session-project .session-item").filter({ hasText: session.name }).click();
      await observer.locator(".approval").waitFor();
      await clickAction("auto-mode");
      await until(() => observer.locator("#auto-mode").getAttribute("aria-pressed").then((value) => value === "true"), "auto mode synchronized across tabs");
      assert.equal(await observer.locator(".approval").count(), 1, "toggling auto does not answer an existing approval");
      await noOverflow(page);
      session.thinkingLevel = "high";
      emit(session, { type: "response", command: "set_thinking_level", success: true });
      await until(() => observer.locator("#thinking-level").inputValue().then((value) => value === "high"), "thinking state synchronized across tabs");
      await page.locator(".approval .approve").click();
      await observer.locator(".approval").waitFor({ state: "hidden" });
      assert.ok(calls.some((call) => call.ui?.id === approvalId && call.ui.confirmed));
      await observer.close();
      const expiredId = requestUi(session, { method: "confirm", title: "Expiring approval" });
      const expiredCard = page.locator(`.approval[data-id="${expiredId}"]`);
      await expiredCard.waitFor(); session.expireUiOnReply = expiredId;
      await expiredCard.locator(".approve").click();
      await expiredCard.waitFor({ state: "hidden" });
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("expired or was already answered")), "stale approval gets a friendly notice");
      await page.waitForTimeout(150);
      assert.equal(calls.filter((call) => call.ui?.id === expiredId).length, 1, "expired approvals are never retried");
      for (const [method, value] of [["select", "Allow once"], ["input", "test input"], ["editor", "edited approval\nsecond line"]]) {
        const id = requestUi(session, { method, title: `Approval ${method}`, options: ["Deny", "Allow once"], prefill: method === "editor" ? "original" : undefined });
        const card = page.locator(`.approval[data-id="${id}"]`); await card.waitFor();
        if (method === "select") await card.locator("select").selectOption(value);
        else await card.locator("input, textarea").fill(value);
        if (method === "editor") {
          const before = session.subscriptions; disconnect(session, true);
          await until(() => session.subscriptions > before, "SSE reset resubscription");
          await until(() => page.locator("#connection-label").textContent().then((text) => text === "Connected"), "reconnect ready");
          assert.equal(await card.locator("textarea").inputValue(), value);
        }
        await card.locator(".approve").click(); await card.waitFor({ state: "hidden" });
        assert.ok(calls.some((call) => call.ui?.id === id && call.ui.value === value));
      }
      await page.locator("#prompt").fill("Keep my chat draft");
      const otherId = requestUi(session, { method: "select", title: "What next?", options: ["1. Review", "2. Other (type an answer)"] });
      await page.locator(".approval select").selectOption("2. Other (type an answer)");
      await page.locator('.approval input[placeholder="Type your answer"]').fill("Run the integration tests instead");
      assert.equal(await page.locator("#composer").isVisible(), false);
      await noOverflow(page);
      await page.screenshot({ path: join(output, `pi-question-${label}.png`), fullPage: true });
      await page.locator(".approval .approve").click();
      await page.locator(".approval").waitFor({ state: "hidden" });
      assert.ok(calls.some((call) => call.ui?.id === otherId && call.ui.value === "2. Other (type an answer)"));
      assert.ok(calls.some((call) => call.id === session.id && call.ui?.value === "Run the integration tests instead"));
      assert.equal(await page.locator("#prompt").inputValue(), "Keep my chat draft");
      assert.equal(await page.locator("#composer").isVisible(), true);

      const delegated = { type: "toolCall", id: `delegated-${label}`, name: "task", arguments: { jobs: [{ role: "explore", prompt: "Inspect sources" }, { role: "explore", prompt: "Inspect tests" }] } };
      emit(session, { type: "tool_execution_start", toolCallId: delegated.id, toolName: "task", args: delegated.arguments });
      emit(session, { type: "tool_execution_update", toolCallId: delegated.id, toolName: "task", partialResult: { details: { jobs: [
        { role: "explore", prompt: "Inspect sources", status: "running", taskId: "child-one", steps: 1, output: "Reading sources" },
        { role: "explore", prompt: "Inspect tests", status: "completed", taskId: "child-two", steps: 2, output: "Tests inspected" },
      ] } } });
      await until(() => page.locator(".subagents").textContent().then((text) => text.includes("Tests inspected")), "child progress inline");
      assert.deepEqual(await page.locator(".subagents summary").allTextContents(), ["1. explorerunning", "2. explorecompleted"]);
      await page.locator(".subagents summary").first().click();
      await page.locator(".subagents summary").last().click();
      assert.equal(await page.locator("#session-title").textContent(), session.name);
      await noOverflow(page);
      const expired = requestUi(session, { method: "confirm", title: "Expiring request", timeout: 100 });
      await page.locator(".approval").waitFor(); resolveUi(session, expired, "extension_ui_expired");
      await page.locator(".approval").waitFor({ state: "hidden" });
      const cancelled = requestUi(session, { method: "input", title: "Cancel this request" });
      await page.locator(".approval").waitFor(); await page.locator(".approval button").filter({ hasText: "Cancel" }).click();
      await until(() => calls.some((call) => call.ui?.id === cancelled && call.ui.cancelled), "approval cancellation");
      const result = { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: "export function main() { return true; }" }], timestamp: ++tick };
      emit(session, { type: "tool_execution_end", toolCallId: tool.id, toolName: tool.name, result }); complete(session, result);
      await page.locator("#stop").click();
      await until(() => !session.streaming, "abort command");
      await until(() => page.locator("#session-status").textContent().then((text) => text === "READY"), "idle after stop");
      assert.equal(await page.locator("article.assistant").count(), 1);
      assert.equal(await page.locator("#messages script").count(), 0);
      session.modelFailures = 1;
      session.catalog = [...models, { provider: "reconnected", id: "new-model", name: "Reconnect model" }];
      const before = session.subscriptions; disconnect(session);
      await until(() => session.subscriptions > before, "EOF reconnect");
      await until(() => page.locator("#connection-label").textContent().then((text) => text === "Connected"), "EOF ready");
      await until(() => page.locator("#model").textContent().then((text) => text.includes("Reconnect model")), "reconnect reloads catalog after transient failure");
      assert.equal(session.subscriptions, before + 1, "catalog retry does not reconnect SSE");
      assert.equal(await page.locator("article.assistant").count(), 1);

      // An ambiguous accepted write must keep its draft and must not be retried.
      await page.locator("#prompt").fill("ambiguous acceptance"); await page.locator("#prompt").press("Enter");
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Nothing was retried")), "ambiguous write warning");
      assert.equal(await page.locator("#prompt").inputValue(), "ambiguous acceptance");
      assert.equal(calls.filter((call) => call.id === session.id && call.command?.message === "ambiguous acceptance").length, 1);

      const promptsBeforeArchive = calls.filter((call) => call.id === session.id && call.command?.type === "prompt").length;
      await page.locator("#prompt").fill("/archive"); await page.locator("#prompt").press("Enter");
      assert.equal(await page.locator("#prompt").inputValue(), "/archive ", "first Enter accepts the suggestion");
      await page.locator("#prompt").press("Enter");
      await until(() => page.locator("#end-dialog").evaluate((dialog) => dialog.open), "/archive opens end dialog");
      assert.equal(await page.locator("#prompt").inputValue(), "", "/archive consumes the draft");
      assert.equal(calls.filter((call) => call.id === session.id && call.command?.type === "prompt").length, promptsBeforeArchive, "/archive does not prompt Pi");
      await page.locator("#cancel-end").click();
      assert.ok(sessions.has(session.id), "cancelling /archive keeps process");
      await clickAction("end-session"); await page.locator("#cancel-end").click();
      assert.ok(sessions.has(session.id), "cancelling confirmation keeps process");
      await clickAction("end-session"); await page.locator("#end-form button[type=submit]").click();
      await until(() => !sessions.has(session.id), "DELETE frees runtime session");
      await until(() => page.locator("#session-title").textContent().then((text) => text === "Pi coding workspace"), "ended selection cleared");
      await openSidebar();
      const historical = page.locator(".archived-sessions .session-item").filter({ hasText: session.name });
      await page.locator("#refresh-sessions").click();
      await new Promise((resolve) => setTimeout(resolve, 1700));
      assert.equal(await page.locator("#sessions > .session-folder .session-item").filter({ hasText: session.name }).count(), 0, "ended session stays out of ordinary history");
      await page.locator(".archived-sessions > summary").click();
      await historical.waitFor();
      assert.ok(saved.has(session.nativeSessionId), "ending does not delete saved history");
      await page.locator("#logout").click();
      await login(page);
      await openSidebar();
      await page.locator(".archived-sessions > summary").click();
      await historical.waitFor();
      await historical.click();
      await until(() => page.locator("#session-status").textContent().then((text) => text === "READY"), "history resumed");
      let resumed = [...sessions.values()].find((entry) => entry.nativeSessionId === session.nativeSessionId);
      assert.ok(resumed && resumed.id !== session.id);
      assert.equal(await page.locator("article.assistant").count(), 1);
      const downloadPromise = page.waitForEvent("download");
      await clickAction("export-conversation");
      const download = await downloadPromise;
      assert.equal(download.suggestedFilename(), `conversation-${session.nativeSessionId}.json`);
      const exported = JSON.parse(await readFile(await download.path(), "utf8"));
      assert.equal(exported.nativeSessionId, session.nativeSessionId);
      assert.deepEqual(exported.entries.map((entry) => entry.message), resumed.messages);
      await download.delete();
      // Re-archive the reopened conversation and retrieve it once more.
      await clickAction("end-session"); await page.locator("#end-form button[type=submit]").click();
      await until(() => !sessions.has(resumed.id), "re-archive frees resumed process");
      await openSidebar();
      await historical.waitFor();
      await historical.click();
      await until(() => page.locator("#session-status").textContent().then((text) => text === "READY"), "archived conversation reopened again");
      resumed = [...sessions.values()].find((entry) => entry.nativeSessionId === session.nativeSessionId);
      assert.equal(await page.locator("article.assistant").count(), 1);
      await noOverflow(page);
      if (label === "mobile") {
        await page.setViewportSize({ width: 360, height: 780 }); await noOverflow(page);
        await page.setViewportSize(viewport);
      }
      // Resolve an old session's write only after a different session has a draft.
      await page.locator("#prompt").fill("delayed acceptance"); await page.locator("#prompt").press("Enter");
      await until(() => Boolean(resumed.releasePrompt), "delayed write arrived");
      await openSidebar(); await page.locator("#new-session").click();
      assert.equal(await page.locator("#new-folder").inputValue(), "", "the deleted folder stays unassigned");
      await page.locator("#new-name").fill(`${label} other session`); await page.locator("#create-session").click();
      await until(() => page.locator("#session-title").textContent().then((text) => text === `${label} other session`), "other session selected");
      await page.locator("#prompt").fill("Keep this other draft");
      assert.equal(await page.locator("#auto-mode").getAttribute("aria-pressed"), "false", "another session starts with auto off");
      await openSidebar();
      const backgroundRow = projectRow(resumed.name);
      const backgroundTab = () => page.locator("#session-tabs .session-tab").filter({ has: page.locator(".session-tab-select", { hasText: resumed.name }) });
      resumed.streaming = true;
      await until(() => backgroundRow.textContent().then((text) => text.includes("Running")), "background running status");
      await until(() => backgroundTab().getAttribute("data-activity").then((value) => value === "running"), "tab shows running status");
      const backgroundUi = requestUi(resumed, { method: "input", title: "Background question" });
      await until(() => backgroundRow.textContent().then((text) => text.includes("Waiting for user reply")), "background reply status");
      await until(() => backgroundTab().getAttribute("data-activity").then((value) => value === "waiting_reply"), "tab shows need-input status");
      assert.equal(await page.title(), "1! | Pi Agent | Agentbox", "text questions count as required user action");
      resolveUi(resumed, backgroundUi);
      const backgroundApproval = requestUi(resumed, { method: "confirm", title: "Background approval" });
      await until(() => backgroundRow.textContent().then((text) => text.includes("Waiting for user action")), "background action status");
      await until(() => backgroundTab().getAttribute("data-activity").then((value) => value === "waiting_action"), "tab shows need-action status");
      assert.equal(await page.title(), "1! | Pi Agent | Agentbox");
      resolveUi(resumed, backgroundApproval); resumed.streaming = false;
      emit(resumed, { type: "agent_settled" });
      await until(() => backgroundRow.textContent().then((text) => text.includes("Finished (unread)")), "background finished status");
      await until(() => backgroundTab().getAttribute("data-activity").then((value) => value === "finished"), "tab shows finished status");
      assert.equal(await page.title(), "1 | Pi Agent | Agentbox", "unread background completion updates the tab");
      assert.equal(resumed.clients.size, 0, "background progress does not consume SSE connections");
      if (label === "mobile") await page.locator("#close-drawer").click();
      resumed.releasePrompt();
      await until(() => calls.some((call) => call.id !== resumed.id && call.command?.type === "get_state"), "other session snapshot");
      assert.equal(await page.locator("#prompt").inputValue(), "Keep this other draft");
      assert.equal(await page.locator("#session-title").textContent(), `${label} other session`);
      const other = [...sessions.values()].find((entry) => entry.name === `${label} other session`);
      await until(() => other.clients.size === 1 && resumed.clients.size === 0, "creating another session closes prior stream");
      assert.ok(await page.locator("#session-tabs .session-tab-select").count() >= 2);
      const creationCount = creations(), runtimeIds = [...sessions.keys()].sort();
      const resumedSubscriptions = resumed.subscriptions, otherSubscriptions = other.subscriptions;
      await selectTab(session.name);
      await drawerClosed();
      await until(() => resumed.clients.size === 1 && other.clients.size === 0, "switch subscribes to existing session and closes other stream");
      assert.equal(resumed.subscriptions, resumedSubscriptions + 1);
      assert.equal(await page.title(), "Pi Agent | Agentbox", "entering a session clears its counter");
      assert.equal(other.subscriptions, otherSubscriptions);
      assert.equal(creations(), creationCount, "switching to a running session sends no creation/resume POST");
      assert.deepEqual([...sessions.keys()].sort(), runtimeIds, "switching does not create a duplicate runtime process");
      await until(() => page.locator("#prompt").inputValue().then((text) => text === ""), "accepted original draft cleared on return");
      await selectTab(other.name);
      await drawerClosed();
      await until(() => other.clients.size === 1 && resumed.clients.size === 0, "return switches subscription and closes prior stream");
      assert.equal(other.subscriptions, otherSubscriptions + 1);
      assert.equal(resumed.subscriptions, resumedSubscriptions + 1);
      assert.equal(creations(), creationCount, "return sends no creation/resume POST");
      assert.deepEqual([...sessions.keys()].sort(), runtimeIds, "return does not create a duplicate runtime process");
      assert.equal(await page.locator("#prompt").inputValue(), "Keep this other draft");
      await closeTab(other.name);
      assert.ok(sessions.has(other.id), "closing a tab keeps its process running");
      assert.equal(calls.some((call) => call.id === other.id && call.method === "DELETE"), false);
      await openSidebar(); await projectRow(other.name).click();
      await drawerClosed();
      assert.equal(await page.locator("#prompt").inputValue(), "Keep this other draft", "closing/reopening retains draft");
            // Exercise history actions separately from the original streaming/history fixtures.
      const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=" };
      const raw = "Raw **markdown** and `code`\n\n```js\nconst copied = true;\n```";
      complete(other, { role: "user", content: "Retained prefix", timestamp: ++tick });
      complete(other, { role: "assistant", model: "pi-reasoning", provider: "historical-provider", responseModel: "actual-response-model", content: [{ type: "text", text: raw }, { type: "thinking", thinking: "SECRET THINKING" }, { type: "toolCall", id: `copy-${label}`, name: "read", arguments: { path: "SECRET TOOL" } }], timestamp: ++tick });
      complete(other, { role: "user", content: [{ type: "text", text: "Restore this **raw** draft" }, image], timestamp: ++tick });
      complete(other, { role: "assistant", content: [{ type: "text", text: "Discarded old response" }], timestamp: ++tick });
      const target = page.locator("article.user").filter({ hasText: "Restore this" });
      const responseTarget = page.locator("article.assistant").filter({ hasText: "Discarded old response" });
      const action = (kind) => (kind === "fork" ? responseTarget : target).locator(`[data-conversation-action="${kind}"]`);
      const ready = async (tab = page) => until(async () => await tab.locator("#session-status").textContent() === "READY" && await tab.locator("#connection-label").textContent() === "Connected", "conversation ready");
      const mutations = () => calls.filter((call) => call.id === other.id && call.conversation === "POST");
      await target.waitFor(); await ready();
      assert.equal(await page.locator(".message-model").textContent(), "pi-reasoning / historical-provider");
      assert.equal(await page.locator(".message-model").getAttribute("title"), "Response model: actual-response-model");
      assert.equal(await page.locator("#model").inputValue(), JSON.stringify(["fixture", "pi-fast"]), "historical label differs from selected model");
      // Actual legacy copy with the secure-context Clipboard API unavailable.
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
        const exec = document.execCommand.bind(document);
        document.execCommand = (command) => {
          const input = document.activeElement;
          const text = input.value.slice(input.selectionStart, input.selectionEnd);
          const copied = exec(command);
          if (copied) window.legacyCopied = text;
          return copied;
        };
      });
      const responseCopy = page.getByRole("button", { name: "Copy response", exact: true }).first();
      await responseCopy.click();
      await until(() => page.evaluate(() => window.legacyCopied).then((text) => text === raw), "message copied without Clipboard API");
      assert.equal(await page.locator("#copy-dialog").isVisible(), false);
      assert.equal(await responseCopy.evaluate((button) => document.activeElement === button), true, "copy restores focus");
      assert.equal(await page.locator(".clipboard-copy").count(), 0, "temporary text is removed");
      const codeCopy = page.locator(".code-heading button").first();
      await codeCopy.click();
      await until(() => page.evaluate(() => window.legacyCopied).then((text) => text === "const copied = true;"), "code copied without Clipboard API");
      await page.evaluate(() => {
        document.execCommand = () => false;
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.copiedText = text; } } });
      });
      await page.getByRole("button", { name: "Copy response", exact: true }).first().click();
      await until(() => page.evaluate(() => window.copiedText === undefined ? false : true), "clipboard write");
      assert.equal(await page.evaluate(() => window.copiedText), raw, "copy contains raw markdown, not thinking or tools");
      await target.getByRole("button", { name: "Copy message", exact: true }).click();
      await until(() => page.evaluate(() => window.copiedText).then((text) => text === "Restore this **raw** draft"), "user text copied without image");
      await codeCopy.click();
      await until(() => page.evaluate(() => window.copiedText).then((text) => text === "const copied = true;"), "modern code copy fallback");
      await page.evaluate(() => {
        document.execCommand = () => { throw new Error("Legacy copy unavailable"); };
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("Clipboard denied"); } } });
      });
      await page.getByRole("button", { name: "Copy response", exact: true }).first().click();
      await page.locator("#copy-dialog").waitFor();
      assert.equal(await page.locator("#copy-text").inputValue(), raw);
      assert.equal(await page.locator("#copy-text").evaluate((node) => node.value.slice(node.selectionStart, node.selectionEnd)), raw);
      await noOverflow(page); await page.locator("#close-copy").click();
      await codeCopy.click();
      await until(() => codeCopy.textContent().then((text) => text === "Selected: copy manually"), "manual code copy fallback");
      assert.equal(await page.evaluate(() => window.getSelection().toString()), "const copied = true;");
      assert.equal(await page.locator(".clipboard-copy").count(), 0);
      assert.equal(await target.locator('[data-conversation-action="fork"]').count(), 0, "user messages only offer revert");
      assert.equal(await responseTarget.locator('[data-conversation-action="revert"]').count(), 0, "agent responses only offer fork");
      for (const kind of ["fork", "revert"]) {
        await action(kind).click(); await page.locator("#conversation-action-dialog").waitFor();
        assert.equal(await page.locator("#conversation-action-preview").textContent(), kind === "fork" ? "Discarded old response" : "Restore this **raw** draft");
        await page.locator("#cancel-conversation-action").click();
        assert.equal(mutations().length, 0, "cancel never mutates");
        assert.equal(await page.locator("#prompt").inputValue(), "Keep this other draft");
      }
      other.streaming = true; emit(other, { type: "agent_start" });
      await until(() => action("fork").isDisabled(), "streaming disables history actions");
      assert.equal(await action("revert").isDisabled(), true);
      other.streaming = false; emit(other, { type: "agent_end" });
      await until(() => action("fork").isEnabled(), "idle enables history actions");
      await page.locator("#image-files").setInputFiles({ name: "draft.png", mimeType: "image/png", buffer: Buffer.from(image.data, "base64") });
      await page.locator(".attachment img").waitFor();
      const preservedDraft = async () => {
        assert.equal(await page.locator("#prompt").inputValue(), "Keep this other draft");
        assert.equal(await page.locator(".attachment img").getAttribute("src"), `data:image/png;base64,${image.data}`);
      };
      await action("fork").click(); await page.locator("#conversation-action-dialog").waitFor();
      other.messages.push({ role: "assistant", content: "Concurrent leaf", timestamp: ++tick });
      await page.locator("#confirm-conversation-action").click();
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Conversation changed")), "stale mutation rejected");
      await ready(); await page.waitForTimeout(300);
      assert.equal(mutations().length, 1, "stale mutations are never automatically retried");
      await preservedDraft();
      for (const kind of ["fork", "revert"]) {
        other.failConversation = true;
        await action(kind).click(); await page.locator("#confirm-conversation-action").click();
        await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Fixture replacement failed")), `${kind} failure shown`);
        await until(() => action(kind).isEnabled(), "failure releases busy controls");
        await preservedDraft(); other.failConversation = false;
        await page.locator("#dismiss-notice").click();
      }
      const originalNative = other.nativeSessionId, originalMessages = structuredClone(other.messages), originalCursor = other.cursor;
      other.holdConversation = true;
      await action("fork").click(); await page.locator("#confirm-conversation-action").click();
      await until(() => Boolean(other.releaseConversation), "fork request gated");
      assert.equal(await action("fork").isDisabled(), true); assert.equal(await action("revert").isDisabled(), true);
      assert.equal(await page.locator("#send").isDisabled(), true);
      other.releaseConversation(); other.holdConversation = false;
      await until(() => page.locator("#session-title").textContent().then((text) => text === `${other.name} fork`), "fork selected");
      await ready();
      const fork = [...sessions.values()].find((entry) => entry.name === `${other.name} fork`);
      assert.ok(fork && fork.id !== other.id && fork.nativeSessionId !== originalNative);
      assert.equal(other.nativeSessionId, originalNative); assert.deepEqual(other.messages, originalMessages); assert.equal(other.cursor, originalCursor);
      assert.deepEqual(fork.messages, originalMessages.slice(0, 4), "fork includes selected agent response but not later messages");
      assert.equal(await page.locator("#prompt").inputValue(), "", "fork has a fresh draft");
      assert.equal(await page.locator(".attachment img").count(), 0, "fork does not copy user attachments into the draft");
      await openSidebar();
      assert.equal(await projects.locator(".session-item.active").textContent().then((text) => text.includes(fork.name)), true);
      await projectRow(other.name).filter({ hasNotText: " fork" }).click();
      await ready(); await preservedDraft();
      const replacementObserver = await context.newPage(); watch(replacementObserver);
      await replacementObserver.goto(origin); await login(replacementObserver);
      if (label === "mobile") await replacementObserver.locator("#open-drawer").click();
      await replacementObserver.locator("#sessions > .session-project .session-item").filter({ hasText: other.name }).filter({ hasNotText: " fork" }).click();
      await ready(replacementObserver);
      await until(() => other.clients.size === 2, "observer subscribed");
      assert.ok((await replacementObserver.locator("#messages").textContent()).includes("Discarded old response"));
      await replacementObserver.locator("#prompt").fill("Observer keeps its own draft");
      const subscriptionsBeforeReplace = other.subscriptions;
      await action("revert").click(); await page.locator("#confirm-conversation-action").click();
      await until(() => Boolean(other.finishReplacement), "replacement source exited");
      await until(() => replacementObserver.locator('[data-conversation-action="revert"]').first().isDisabled(), "observer locked during replacement");
      await page.waitForTimeout(200);
      assert.equal(other.conversationReplacing, true);
      assert.equal(await page.locator("#send").isDisabled(), true);
      other.finishReplacement();
      await ready(); await ready(replacementObserver);
      await until(() => other.subscriptions >= subscriptionsBeforeReplace + 2, "both browsers reconnect after replacement");
      assert.ok(sessions.has(other.id)); assert.notEqual(other.nativeSessionId, originalNative);
      assert.deepEqual(other.messages, originalMessages.slice(0, 2));
      assert.equal(other.events.length, 1); assert.ok(other.events[0].id > originalCursor + 2, "new event ring retains monotonic cursor");
      assert.equal(await page.locator("#session-title").textContent(), other.name);
      assert.equal(await page.locator("#prompt").inputValue(), "Restore this **raw** draft");
      assert.equal(await page.locator(".attachment img").getAttribute("src"), `data:image/png;base64,${image.data}`);
      for (const tab of [page, replacementObserver]) {
        await until(() => tab.locator("article.message").count().then((count) => count === 2), "replacement clears old transcript");
        assert.equal((await tab.locator("#messages").textContent()).includes("Discarded old response"), false);
        assert.equal((await tab.locator("#messages").textContent()).includes("Concurrent leaf"), false);
        await noOverflow(tab);
      }
      assert.equal(await replacementObserver.locator("#prompt").inputValue(), "Observer keeps its own draft");
      await page.locator("#model").selectOption(JSON.stringify(["fixture", "pi-reasoning"]));
      await until(() => other.model.id === "pi-reasoning", "post-revert write uses replacement native ID");
      await replacementObserver.close();
      assert.equal(mutations().length, 5, "cancel, stale and failure paths never silently retry");
      console.log(`${label}: PASS raw copy, clipboard fallback, historical model/title, action cancel, busy controls, stale/no retry, failure drafts, fork identity/fresh draft, revert identity/draft/images, observer replacement reconnect`);
      // Consecutive action-only messages share one header, with useful collapsed inputs.
      const commands = [
        ["read", { path: "src/config.mjs" }, "src/config.mjs"],
        ["bash", { command: "npm test\n && echo '<script>unsafe</script>' " + "x".repeat(200) }, "npm test"],
        ["write", { path: "src/output.mjs", content: "hidden file body" }, "src/output.mjs"],
        ["edit", { path: "src/output.mjs", edits: [] }, "src/output.mjs"],
      ];
      for (const [index, [name, args]] of commands.entries()) {
        const id = `compact-${label}-${index}`;
        complete(other, { role: "assistant", model: "pi-fast", provider: "fixture", content: [{ type: "thinking", thinking: "Plan this operation" }, { type: "toolCall", id, name, arguments: args }], timestamp: ++tick });
        complete(other, { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "Done" }], timestamp: ++tick });
      }
      emit(other, { type: "agent_end" });
      const group = page.locator(".action-group");
      await until(() => group.locator(".tool-detail").count().then((count) => count === 4), "compact action group");
      assert.equal(await group.locator(".message-header").count(), 1);
      for (const [index, [, , preview]] of commands.entries()) assert.ok((await group.locator(".tool-preview").nth(index).textContent()).startsWith(preview));
      assert.ok((await group.locator(".tool-preview").nth(1).textContent()).endsWith("…"));
      assert.equal(await group.locator("script").count(), 0, "command previews are text, never HTML");
      other.failConversation = true;
      await group.locator('[data-conversation-action="fork"]').click();
      await page.locator("#confirm-conversation-action").click();
      await until(() => page.locator("#notice-text").textContent().then((text) => text.includes("Fixture replacement failed")), "group fork boundary captured");
      assert.equal(mutations().at(-1).body.entryId, entryIds.get(other.messages.at(-2)), "group fork targets its final assistant action, not its first");
      other.failConversation = false;
      await page.locator("#dismiss-notice").click();
      await group.locator(".tool-summary").nth(1).click();
      assert.ok((await group.locator(".tool-detail[open] pre").first().textContent()).includes("x".repeat(200)), "expanded input retains the full command");
      await noOverflow(page);
      await openSidebar(); await page.locator("#refresh-sessions").click();
      if (label === "mobile") await page.locator("#close-drawer").click();
      await drawerClosed();
      await until(() => group.locator(".tool-detail[open]").count().then((count) => count === 1), "expanded action survives refresh");
      assert.deepEqual(await page.evaluate(() => ({ local: Object.keys(localStorage).filter((key) => !["agentbox.pi.session-folders.v1", "agentbox.pi.pinned-folders.v1", "agentbox.pi.clear-folder-structure.v1", "agentbox.pi.recents.v1"].includes(key)).sort(), session: Object.keys(sessionStorage), cookies: document.cookie })), { local: ["agentbox.pi.hidden-models.v1", "agentbox.pi.hide-profile.v1"], session: ["agentbox.pi.open-tabs.v1"], cookies: "" }, "only preferences and tab IDs persist, not auth or drafts");
      const recentKeys = await page.evaluate(() => JSON.parse(localStorage.getItem("agentbox.pi.recents.v1")).map(Object.keys));
      assert.ok(recentKeys.length && recentKeys.every(keys => keys.every(key => ["id", "nativeSessionId", "profile"].includes(key))), "Recents only store identifiers");
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), null, "default login does not store auth");
      await openSidebar(); await page.locator("#logout").click(); await page.locator("#login-dialog").waitFor();
      assert.equal(await page.locator("#token").inputValue(), "");
      assert.equal(await page.title(), "Pi Agent | Agentbox", "logout clears tab counters");
      assert.equal(await page.locator("#prompt").inputValue(), "");
      assert.equal(await page.locator("#messages").textContent(), "");
      await page.locator("#remember-token").check();
      await login(page);
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), "smoke-token", "remember stores bearer token");
      await page.reload();
      await page.locator("#login-dialog").waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), "smoke-token", "remembered token survives reload");
      await openSidebar(); await page.locator("#logout").click(); await page.locator("#login-dialog").waitFor();
      assert.equal(await page.evaluate(() => localStorage.getItem("agentbox.pi.auth-token.v1")), null, "logout clears remembered token");
      assert.equal(await page.locator("#remember-token").isChecked(), false);
      assert.deepEqual(errors, [], "No browser JS or CSP errors");
      console.log(`${label}: PASS login, session, initial snapshot click race, same-session no-op/model/draft/drawer, healthy Refresh, model, image paste, deltas, queue, tool, all approvals, reset/EOF, no retry, stop, DELETE/cancel, history, overflow, session-switch write race, switch/return stream cleanup/no creation, logout, remember-me`);
    } catch (error) {
      await page.screenshot({ path: join(output, `pi-workspace-${label}-failure.png`), fullPage: true }).catch(() => {});
      console.error("Browser errors:", errors); throw error;
    } finally { await context.close(); }
  }
  assert.deepEqual(serverErrors, []);
  if (!responsiveOnly && !recoveryOnly && !tabsOnly && !cacheOnly && process.env.SETTINGS_ONLY !== "1" && process.env.FOLDERS_TABS_ONLY !== "1") console.log(`Screenshots: ${join(output, "pi-workspace-desktop.png")} and ${join(output, "pi-workspace-mobile.png")}`);
} finally {
  await browser.close(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
}
