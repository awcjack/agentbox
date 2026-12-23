import { createPreviewInput, previewPoint, previewWheel } from "./browser-input.mjs";

// Live browser state is deliberately memory-only and bound to one native conversation.
export const FRAME_TTL = 5_000, LEASE_TTL = 30_000, RENEW_INTERVAL = 10_000;
const id = (value) => typeof value === "string" && value.length > 0 && value.length <= 512;
const identityName = (value) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
const responseIdentity = (value) => value?.identity === undefined ? "default" : value.identity;
const refPattern = /^@e[1-9][0-9]{0,8}$/;
const timestamp = (value) => Number.isSafeInteger(value) && value >= 0;
const monotonicNow = () => performance.now();
function invalid() { throw Object.assign(new Error("Invalid browser response. Close and reopen Browser to reconnect."), { code: "invalid_browser_response" }); }

export function validateFrame(frame, nativeSessionId, identity = "default") {
  if (responseIdentity(frame) !== identity || frame?.version !== 1 || frame.nativeSessionId !== nativeSessionId || !id(frame.browserSessionId)
    || !id(frame.frameId) || !timestamp(frame.createdAt) || !timestamp(frame.serverTime)
    || !Number.isInteger(frame.width) || frame.width < 320 || frame.width > 2560 || !Number.isInteger(frame.height) || frame.height < 240 || frame.height > 1600 || frame.mimeType !== "image/jpeg"
    || typeof frame.data !== "string" || frame.data.length > 819200 || !frame.data.length
    || frame.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)
    || !Array.isArray(frame.refs) || frame.refs.length > 100
    || frame.refs.some((r) => typeof r?.ref !== "string" || !refPattern.test(r.ref) || typeof r.role !== "string" || r.role.length > 512 || typeof r.name !== "string" || r.name.length > 512)
    || new Set(frame.refs.map((r) => r.ref)).size !== frame.refs.length
    || !["agent", "human"].includes(frame.control?.mode)) invalid();
  const { tabs } = frame;
  if (tabs !== undefined && (!Array.isArray(tabs) || !tabs.length || tabs.length > 32
    || tabs.some(t => typeof t?.tabId !== "string" || !/^t[1-9][0-9]{0,9}$/.test(t.tabId) || typeof t.active !== "boolean"
      || typeof t.title !== "string" || t.title.length > 256 || t.title.includes("\0"))
    || new Set(tabs.map(t => t.tabId)).size !== tabs.length || tabs.filter(t => t.active).length !== 1)) invalid();
  const bytes = atob(frame.data);
  if (bytes.length > 600 * 1024 || bytes.length < 4 || btoa(bytes) !== frame.data
    || bytes.charCodeAt(0) !== 255 || bytes.charCodeAt(1) !== 216 || bytes.charCodeAt(2) !== 255) invalid();
  if (frame.url !== undefined && frame.url !== null) {
    let location;
    try { location = new URL(frame.url); } catch { invalid(); }
    if (typeof frame.url !== "string" || frame.url.length > 4096 || (!["http:", "https:"].includes(location.protocol) && location.href !== "about:blank") || location.username || location.password) invalid();
  }
  return frame;
}

export function validateInput(request, refs, size = { width: 2560, height: 1600 }) {
  const fields = { tab_new: [], tab_switch: ["tabId"], tab_close: ["tabId"], open: ["url"], click: ["ref"], fill: ["ref", "text"], pointer: ["x", "y"], wheel: ["x", "y", "deltaX", "deltaY"], resize: ["width", "height"], type: ["text"], press: ["key"], scroll: ["direction", "amount"], back: [], forward: [], reload: [] };
  if (typeof request?.action !== "string" || !Object.hasOwn(fields, request.action) || Object.keys(request).some((key) => key !== "action" && !fields[request.action].includes(key))) throw new Error("Unsupported browser action.");
  if (request.action.startsWith("tab_") && (!size.tabs?.length
    || (request.action === "tab_new" ? size.tabs.length >= 32 : !size.tabs.some(t => t.tabId === request.tabId))
    || (request.action === "tab_close" && size.tabs.length === 1))) throw new Error("Choose an available tab and keep at least one open.");
  if (["click", "fill"].includes(request.action) && !refs.some((r) => r.ref === request.ref)) throw new Error("Choose a reference from the current frame.");
  if (request.action === "fill" && (typeof request.text !== "string" || request.text.length > 10000 || request.text.includes("\0"))) throw new Error("Fill text must be at most 10000 characters without NUL.");
  if (["pointer", "wheel"].includes(request.action) && (!Number.isInteger(request.x) || request.x < 0 || request.x >= size.width || !Number.isInteger(request.y) || request.y < 0 || request.y >= size.height)) throw new Error("Point inside the current browser preview.");
  if (request.action === "wheel" && (![request.deltaX, request.deltaY].every(v => Number.isInteger(v) && Math.abs(v) <= 2000) || (!request.deltaX && !request.deltaY))) throw new Error("Invalid wheel movement.");
  if (request.action === "resize" && (!Number.isInteger(request.width) || request.width < 320 || request.width > 2560 || !Number.isInteger(request.height) || request.height < 240 || request.height > 1600)) throw new Error("Use a viewport width of 320–2560 and height of 240–1600 pixels.");
  if (request.action === "type" && (typeof request.text !== "string" || !request.text.length || request.text.length > 10000 || request.text.includes("\0"))) throw new Error("Type at most 10000 characters without NUL.");
  if (request.action === "press" && (typeof request.key !== "string" || !/^[A-Za-z0-9+ _]{1,64}$/.test(request.key))) throw new Error("Enter a key combination (at most 64 characters).");
  if (request.action === "scroll" && (!["up", "down", "left", "right"].includes(request.direction) || !Number.isInteger(request.amount) || request.amount < 1 || request.amount > 2000)) throw new Error("Scroll amount must be 1–2000.");
  if (request.action === "open") {
    let url;
    try { url = new URL(request.url); } catch { /* Fail below. */ }
    if (typeof request.url !== "string" || request.url.length > 4096 || !url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Enter an HTTP(S) URL without embedded credentials.");
  }
  return { ...request };
}

// request must retain the OLD auth/session binding through disposal, including a
// late acquire acknowledgement. Reads abort; mutations never retry. Release is
// best effort (including on hidden/logout); server-side lease expiry is the fallback.
export function createBrowserController({ sessionId, nativeSessionId, request, onChange = () => {}, visible = true, initialIdentity, now = monotonicNow, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!id(sessionId) || !id(nativeSessionId)) throw new Error("A live native session is required.");
  const base = `/v1/sessions/${encodeURIComponent(sessionId)}/browser`;
  const connecting = "Connecting to the main conversation's browser…", paused = "Browser preview paused while this tab is hidden.";
  let identity = "default", identities = [{ name: "default", ready: false }];
  let restoreIdentity = identityName(initialIdentity) ? initialIdentity : null;
  let reads = new AbortController();
  let disposed = false, started = false, polling = false, busy = false, revision = 0, failures = 0, pendingOperation = "", lastPollAt = -Infinity;
  let status = null, frame = null, frameDeadline = -Infinity, lease = null, message = visible ? connecting : paused, controlError = "";
  let pollTimer, renewTimer, freshnessTimer;
  function getState() {
    const time = now();
    const fresh = Boolean(frame && frameDeadline > time);
    const held = Boolean(lease && lease.deadline > time);
    const control = visible && !disposed && !busy && status?.permissions.control === true && status?.capabilities.takeover === true;
    return { identity, identities, canSwitchIdentity: visible && !disposed && !busy && !held, status, frame, frameDeadline, message, busy, pendingOperation, disposed, held, fresh,
      awaitingStatus: message === connecting || message === paused, previewFailed: failures > 0,
      canAcquire: control && status.ready === true && status.control.mode === "agent" && !held,
      canInput: control && held && fresh,
      canRelease: visible && !disposed && !busy && held };
  }
  function emit() {
    clearTimer(freshnessTimer);
    if (disposed) return;
    const deadlines = [frameDeadline, lease?.deadline].filter((v) => v > now());
    if (deadlines.length) freshnessTimer = setTimer(emit, Math.min(...deadlines) - now());
    onChange(getState());
  }
  const call = (suffix, body, signal, ownIdentity = identity) => request(`${base}${suffix}${!body && ownIdentity !== "default" ? `?identity=${encodeURIComponent(ownIdentity)}` : ""}`, { nativeSessionId, ...(body ? { body: { identity: ownIdentity, ...body } } : {}), ...(signal ? { signal } : {}) });
  function binding(value, browserId = status?.browserSessionId, ownIdentity = identity) {
    if (responseIdentity(value) !== ownIdentity || value?.version !== 1 || value.nativeSessionId !== nativeSessionId || !id(value.browserSessionId) || (browserId && value.browserSessionId !== browserId)) invalid();
  }
  function bestRelease(oldLease) {
    if (!oldLease) return;
    void call("/control", { operation: "release", browserSessionId: oldLease.browserSessionId, leaseId: oldLease.leaseId }, undefined, responseIdentity(oldLease)).catch(() => {});
  }
  function forgetLease(release = true) {
    clearTimer(renewTimer);
    const old = lease; lease = null; frame = null; revision++;
    if (release) bestRelease(old);
  }
  function schedulePoll(delay = 1000) {
    clearTimer(pollTimer);
    if (visible && !disposed) pollTimer = setTimer(poll, delay);
  }
  function refreshSoon() { schedulePoll(lease ? Math.max(0, lastPollAt + 250 - now()) : 1000); }
  async function poll() {
    if (disposed || !visible || polling) return;
    if (busy) { schedulePoll(250); return; }
    const { signal } = reads;
    polling = signal;
    lastPollAt = now();
    let ownRevision = revision;
    try {
      const next = await call("", undefined, signal);
      if (disposed || ownRevision !== revision) return;
      // Status discovers the current browser within this native conversation.
      // Agent close/reopen rotates that browser ID; frames and mutations must
      // still match the newly acknowledged ID, never the previous browser.
      binding(next, null);
      if (next.available !== true || typeof next.ready !== "boolean" || next.permissions?.view !== true
        || typeof next.permissions.control !== "boolean" || next.capabilities?.liveView !== true
        || !["agent", "human"].includes(next.control?.mode)) invalid();
      const replaced = status && next.browserSessionId !== status.browserSessionId;
      if (replaced) {
        forgetLease();
        controlError = "";
        ownRevision = revision;
      }
      const known = next.identities === undefined && identity === "default" ? [{ name: "default", ready: next.ready }] : next.identities;
      if (!Array.isArray(known) || !known.length || known.length > 8
        || known.some(entry => !identityName(entry?.name) || typeof entry.ready !== "boolean")
        || new Set(known.map(entry => entry.name)).size !== known.length
        || !known.some(entry => entry.name === "default")
        || !known.some(entry => entry.name === identity && entry.ready === next.ready)) invalid();
      identities = known.map(({ name, ready }) => ({ name, ready }));
      // Discover through default first: a remembered identity may have been
      // closed while this pane was unmounted. Restore only a current selection,
      // never browser authority, frames or input drafts.
      if (restoreIdentity !== null) {
        const saved = restoreIdentity;
        restoreIdentity = null;
        if (selectIdentity(saved)) return;
      }
      const firstStatus = !status;
      status = next;
      if (lease && (!next.ready || next.permissions.control !== true || next.capabilities.takeover !== true || next.control.mode !== "human" || lease.deadline <= now())) {
        forgetLease(); ownRevision = revision;
      }
      message = controlError || (!next.ready ? "The agent has not opened a browser. Preview never starts it."
        : lease ? "You have control. Agent browser actions are paused."
        : next.control.mode === "human" ? "Another human control lease is active."
        : next.permissions.control && next.capabilities.takeover === true ? "Take control to interact or switch tabs." : "Read-only browser preview (server permission/capability).");
      if (!next.ready) { frame = null; frameDeadline = -Infinity; failures = 0; emit(); return; }
      if (replaced || firstStatus) emit();
      const sentAt = now();
      const nextFrame = await call("/frame", undefined, signal);
      if (disposed || ownRevision !== revision) return;
      validateFrame(nextFrame, nativeSessionId, identity);
      if (nextFrame.browserSessionId !== status.browserSessionId) {
        // The agent can close/reopen between the two reads. Never show a
        // mismatched frame or bind to it: rediscover through status instead.
        forgetLease(); status = null; frameDeadline = -Infinity;
        message = "Browser changed. Waiting for the preview to refresh…";
        failures = Math.min(failures + 1, 4);
        emit(); return;
      }
      if (lease && nextFrame.control.mode !== "human") forgetLease();
      frame = nextFrame;
      const age = frame.serverTime - frame.createdAt;
      // Convert server-relative time to a conservative local deadline, charging
      // the whole request to freshness. Late frames can be viewed, not used.
      frameDeadline = age >= 0 && age < FRAME_TTL ? sentAt + FRAME_TTL - age : -Infinity;
      failures = 0;
      emit();
    } catch (error) {
      if (disposed || ownRevision !== revision) return;
      frame = null;
      message = error.message || "Browser preview unavailable.";
      failures = Math.min(failures + 1, 4);
      // Auth/identity/protocol errors fail closed until an explicit reopen.
      if ([401, 403, 404, 409].includes(error.status) || ["browser_session_changed", "invalid_browser_request", "invalid_browser_response", "browser_bridge_closed"].includes(error.code)) {
        if (error.code === "browser_bridge_closed") message = "Browser bridge closed. Restart the conversation process to reconnect; reopening this pane cannot reconnect it.";
        status = null; forgetLease(); disposed = true; reads.abort();
        clearTimer(renewTimer); clearTimer(freshnessTimer); onChange(getState());
      } else emit();
    } finally {
      // A selection can start a new poll before an aborted read settles.
      // The old read must neither clear its single-flight guard nor reschedule it.
      if (polling !== signal) return;
      polling = false;
      if (failures) schedulePoll(Math.min(8000, 1000 * 2 ** failures)); else refreshSoon();
    }
  }
  function scheduleRenew(delay = RENEW_INTERVAL) {
    clearTimer(renewTimer);
    if (!disposed && lease) renewTimer = setTimer(() => {
      if (!lease || lease.deadline <= now()) { forgetLease(); message = "Control lease expired. Take control again explicitly."; emit(); return; }
      if (busy) { scheduleRenew(250); return; }
      void mutate("renew");
    }, delay);
  }
  async function mutate(operation, input) {
    const state = getState();
    if (disposed || busy || (operation === "acquire" ? !state.canAcquire : operation === "input" ? !state.canInput : !state.held)) return false;
    let action;
    try { if (operation === "input") action = validateInput(input, frame.refs, frame); }
    catch (error) { message = controlError = error.message; emit(); return false; }
    controlError = "";
    const browserSessionId = status.browserSessionId;
    const body = { identity, operation, browserSessionId, ...(operation !== "acquire" ? { leaseId: lease.leaseId } : {}), ...(action ? { frameId: frame.frameId, request: action } : {}) };
    busy = true; pendingOperation = operation;
    // Invalidate in-flight reads. Page input/acquisition/release consume the
    // actionable frame; renewal preserves its original freshness deadline.
    revision++;
    if (operation !== "renew") frame = null;
    // Drop the local lease BEFORE attempting release: a failed release or a
    // concurrent dispose must not retry the same mutation. Expiry is the fallback.
    if (operation === "release") forgetLease(false);
    const ownRevision = revision;
    emit();
    try {
      const sentAt = now();
      const result = await call("/control", body);
      binding(result, browserSessionId, body.identity);
      if (["acquire", "renew"].includes(operation)) {
        if (!id(result.leaseId) || !timestamp(result.expiresAt) || !timestamp(result.serverTime)) invalid();
        if (operation === "renew" && result.leaseId !== body.leaseId) invalid();
        if (disposed || ownRevision !== revision) {
          // A late acquire created a new lease; a late renewal only touched
          // the known lease already released by the lifecycle change.
          if (operation === "acquire") bestRelease(result);
          return false;
        }
        const remaining = result.expiresAt - result.serverTime, deadline = sentAt + remaining;
        if (deadline <= now() || remaining > LEASE_TTL) {
          if (operation === "acquire") bestRelease(result);
          throw new Error("Control lease is no longer fresh. Take control again explicitly.");
        }
        lease = { ...result, identity: body.identity, deadline }; scheduleRenew();
        message = "You have control. Click, type or scroll in the preview.";
      } else {
        if (result.accepted !== true) invalid();
        if (disposed || ownRevision !== revision) return false;
        if (operation === "release") { forgetLease(false); message = "Control released to the agent."; }
        else message = "You have control. Click, type or scroll in the preview.";
      }
      return true;
    } catch (error) {
      if (!disposed && ownRevision === revision) {
        message = `${error.message || "Browser control failed."} Nothing was retried; check the preview before another action.`;
        // Ambiguous failures drop authority. An explicit stale-frame rejection
        // performed no input, so retain the lease but never retry the gesture.
        if (!(operation === "input" && error.code === "browser_frame_stale")) forgetLease();
        else message = "The preview updated before your input arrived. Check the preview and try again. Nothing was retried.";
        if (operation === "acquire") message += " If acquisition succeeded, its lease expires within 30 seconds.";
        controlError = message;
      }
      return false;
    } finally {
      busy = false; pendingOperation = "";
      if (!disposed) { emit(); refreshSoon(); }
    }
  }
  function selectIdentity(name) {
    if (!getState().canSwitchIdentity || name === identity || !identityName(name) || !identities.some(entry => entry.name === name)) return false;
    restoreIdentity = null;
    reads.abort(); clearTimer(pollTimer); clearTimer(freshnessTimer); clearTimer(renewTimer);
    polling = false;
    revision++; identity = name; reads = new AbortController();
    status = null; frame = null; frameDeadline = -Infinity; lease = null;
    controlError = ""; failures = 0; message = visible ? connecting : paused;
    emit();
    if (visible && started) void poll();
    return true;
  }
  return {
    getState,
    // Preserve a pending selection through rapid unmount/remount cycles too.
    getViewIdentity: () => restoreIdentity ?? identity,
    selectIdentity,
    start() { if (!started && !disposed) { started = true; emit(); void poll(); } },
    setVisible(next) {
      if (disposed || next === visible) return;
      visible = next;
      if (!visible) {
        reads.abort(); clearTimer(pollTimer); polling = false;
        forgetLease(); status = null; frameDeadline = -Infinity;
        controlError = ""; failures = 0; message = paused;
      } else {
        reads = new AbortController(); message = connecting;
      }
      emit();
      if (visible && started) void poll();
    },
    acquire: () => mutate("acquire"), release: () => mutate("release"), input: (value) => mutate("input", value),
    dispose() {
      if (disposed) return;
      disposed = true; revision++; reads.abort();
      clearTimer(pollTimer); clearTimer(renewTimer); clearTimer(freshnessTimer);
      forgetLease(); status = null; frame = null;
    },
  };
}

// Small DOM adapter: page-sourced accessibility labels are always textContent,
// never HTML. Inputs/drafts belong only to this mounted pane.
export function mountBrowserPanel(root, options) {
  const doc = root.ownerDocument;
  function node(tag, text, className) {
    const el = doc.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  const panel = node("section", "", "browser-panel");
  const identityLabel = node("label", "Browser identity");
  const identitySelect = node("select"); identitySelect.setAttribute("aria-label", "Browser identity");
  identityLabel.append(identitySelect);
  const identityHint = node("p", "Named identities keep separate, temporary logins. Ask the agent to open one; release control before switching.", "field-note");
  identitySelect.addEventListener("change", () => {
    controller.selectIdentity(identitySelect.value);
    identitySelect.value = controller.getState().identity;
  });
  const notice = node("p"); notice.setAttribute("role", "status");
  const hint = node("p", "Selected identity in the main conversation only. Preview is untrusted page content. Human control pauses structured browser actions across the delegated family; website effects are not undone by reverting chat.", "field-note");
  const image = node("img", "", "browser-frame"); image.alt = "Live preview of the main conversation's browser tab"; image.hidden = true;
  image.draggable = false;
  const viewport = node("div", "", "browser-viewport");
  const keyboard = node("textarea", "", "browser-keyboard");
  keyboard.setAttribute("aria-label", "Type in browser preview"); keyboard.tabIndex = -1;
  keyboard.autocomplete = "off"; keyboard.spellcheck = false; keyboard.setAttribute("autocapitalize", "off");
  const directHelp = "Take control, then click, type or scroll in the preview. Paste and editing keys are supported.";
  const directHint = node("p", directHelp, "field-note");
  directHint.setAttribute("role", "status");
  viewport.append(image, keyboard);
  const age = node("p", "", "field-note");
  const controls = node("div", "", "browser-control-row");
  function button(parent, label, run) {
    const el = node("button", label, "text-button"); el.type = "button";
    el.addEventListener("click", () => { if (parent === actions) { direct?.reset(); keyboard.value = ""; } run(); });
    parent.append(el); return el;
  }
  const acquire = button(controls, "Take control", () => void controller.acquire());
  const release = button(controls, "Release control", () => void controller.release());
  let viewMode = "normal", resizeDrag;
  function setViewMode(value) {
    stopResize();
    viewMode = value;
    viewport.className = `browser-viewport${value === "normal" ? "" : ` is-${value}`}`;
    viewport.style.height = "";
    expand.textContent = value === "expanded" ? "Restore preview" : "Expand preview";
    expand.setAttribute("aria-pressed", String(value === "expanded"));
    fullscreen.textContent = value === "fullscreen" ? "Exit fullscreen" : "Full screen";
    fullscreen.setAttribute("aria-pressed", String(value === "fullscreen"));
  }
  const expand = button(controls, "Expand preview", () => setViewMode(viewMode === "expanded" ? "normal" : "expanded"));
  expand.setAttribute("aria-pressed", "false");
  const fullscreen = button(controls, "Full screen", () => setViewMode(viewMode === "fullscreen" ? "expanded" : "fullscreen"));
  fullscreen.setAttribute("aria-pressed", "false");
  viewport.append(controls);
  const { paneResize } = options;
  const resizeHandle = node("button", "↙", "browser-resize-handle");
  resizeHandle.type = "button";
  resizeHandle.setAttribute("aria-label", "Resize browser preview and pane");
  resizeHandle.title = "Drag to resize the preview and pane, or use the arrow keys";
  function stopResize() {
    if (!resizeDrag) return;
    const { pointerId } = resizeDrag;
    resizeDrag = null;
    if (resizeHandle.hasPointerCapture(pointerId)) resizeHandle.releasePointerCapture(pointerId);
  }
  function setPreviewHeight(height) {
    const max = Math.round(doc.defaultView.innerHeight * 0.75);
    viewport.style.height = `${Math.max(160, Math.min(max, Math.round(height)))}px`;
  }
  if (paneResize) {
    viewport.append(resizeHandle);
    resizeHandle.addEventListener("pointerdown", event => {
      if (!event.isPrimary || event.button !== 0 || resizeDrag) return;
      event.preventDefault();
      resizeHandle.focus({ preventScroll: true });
      resizeDrag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        lastX: event.clientX, width: paneResize.getWidth(), height: viewport.getBoundingClientRect().height };
      resizeHandle.setPointerCapture(event.pointerId);
    });
    resizeHandle.addEventListener("pointermove", event => {
      if (resizeDrag?.pointerId !== event.pointerId) return;
      if (event.clientX !== resizeDrag.lastX) paneResize.setWidth(resizeDrag.width + resizeDrag.x - event.clientX);
      setPreviewHeight(resizeDrag.height + event.clientY - resizeDrag.y);
      resizeDrag.lastX = event.clientX;
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      resizeHandle.addEventListener(type, event => { if (resizeDrag?.pointerId === event.pointerId) stopResize(); });
    }
    resizeHandle.addEventListener("blur", stopResize);
    resizeHandle.addEventListener("keydown", event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const step = event.shiftKey ? 40 : 10;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") paneResize.setWidth(paneResize.getWidth() + (event.key === "ArrowLeft" ? step : -step));
      else if (event.key === "ArrowUp" || event.key === "ArrowDown") setPreviewHeight(viewport.getBoundingClientRect().height + (event.key === "ArrowDown" ? step : -step));
      else return;
      event.preventDefault();
    });
  }
  let addressDraft = false;
  const addressBar = node("div", "", "browser-address-bar");
  addressBar.setAttribute("role", "group"); addressBar.setAttribute("aria-label", "Browser navigation");
  function navigate(request) {
    if (!controller.getState().canInput) return;
    direct.reset(); keyboard.value = "";
    void controller.input(request).then(accepted => { if (accepted && request.action === "open") { addressDraft = false; address.blur?.(); } });
  }
  const tabBar = node("div", "", "browser-tabs"); tabBar.hidden = true;
  tabBar.setAttribute("role", "group"); tabBar.setAttribute("aria-label", "Browser tabs");
  const tabList = node("div", "", "browser-tab-list"); tabBar.append(tabList);
  const newTab = button(tabBar, "+", () => navigate({ action: "tab_new" }));
  newTab.setAttribute("aria-label", "New tab"); newTab.title = "New tab";
  let tabButtons = [], activeTab;
  function renderTabs(tabs, enabled) {
    const selected = tabs.find(t => t.active)?.tabId;
    tabBar.hidden = !tabs.length;
    newTab.disabled = !enabled || tabs.length >= 32;
    // Preserve focus and horizontal scroll across preview polls/title updates.
    if (tabButtons.length !== tabs.length || tabs.some((t, i) => t.tabId !== tabButtons[i].tabId)) {
      tabButtons = tabs.map(({ tabId }) => {
        const group = node("div", "", "browser-tab");
        const select = button(group, "", () => navigate({ action: "tab_switch", tabId }));
        const close = button(group, "×", () => navigate({ action: "tab_close", tabId }));
        return { tabId, group, select, close };
      });
      tabList.replaceChildren(...tabButtons.map(t => t.group));
    }
    tabs.forEach(({ title, tabId, active }, i) => {
      const { group, select, close } = tabButtons[i];
      const label = title.trim() || `Tab ${tabId.slice(1)}`;
      if (select.textContent !== label) select.textContent = label;
      select.title = label; select.setAttribute("aria-pressed", String(active));
      select.disabled = !enabled || active;
      close.title = `Close ${label}`; close.setAttribute("aria-label", close.title);
      close.disabled = !enabled || tabs.length === 1;
      if (active && activeTab !== selected && tabList.scrollWidth > tabList.clientWidth) {
        // Reveal the selected tab without scrolling the host chat or pane.
        const item = group.getBoundingClientRect(), strip = tabList.getBoundingClientRect();
        if (item.left < strip.left) tabList.scrollLeft += item.left - strip.left;
        else if (item.right > strip.right) tabList.scrollLeft += item.right - strip.right;
      }
    });
    activeTab = selected;
  }
  const navigation = [];
  for (const [action, label, symbol] of [["back", "Browser back", "←"], ["forward", "Browser forward", "→"], ["reload", "Reload browser", "↻"]]) {
    const control = button(addressBar, symbol, () => navigate({ action }));
    control.setAttribute("aria-label", label); control.title = label; navigation.push(control);
  }
  const address = node("input"); address.type = "text"; address.inputMode = "url"; address.maxLength = 4096;
  address.setAttribute("aria-label", "Browser URL"); address.placeholder = "Page address · http:// or https://";
  address.autocomplete = "off"; address.spellcheck = false;
  address.addEventListener("input", () => { addressDraft = true; });
  address.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); navigate({ action: "open", url: address.value.trim() }); } });
  addressBar.append(address);
  const go = button(addressBar, "Go", () => navigate({ action: "open", url: address.value.trim() }));
  go.setAttribute("aria-label", "Go to URL"); navigation.push(go);
  const previewOptions = node("div", "", "browser-preview-options");
  button(previewOptions, "Fit preview", () => setViewMode("normal"));
  const dimensions = node("span", "", "field-note"); previewOptions.append(dimensions);
  const resolutionFields = node("fieldset", "", "browser-resolution"); resolutionFields.append(node("legend", "Browser viewport"));
  function resolutionField(label, input) { const wrap = node("label", label); wrap.append(input); resolutionFields.append(wrap); return input; }
  const preset = resolutionField("Resolution preset", node("select"));
  for (const [value, label] of [["1280x720", "Desktop · 1280 × 720"], ["1920x1080", "Full HD · 1920 × 1080"], ["1440x900", "Laptop · 1440 × 900"], ["1366x768", "Laptop · 1366 × 768"], ["768x1024", "Tablet · 768 × 1024"], ["390x844", "Phone · 390 × 844"], ["360x800", "Small phone · 360 × 800"], ["custom", "Custom"]]) {
    const option = node("option", label); option.value = value; preset.append(option);
  }
  const width = resolutionField("Viewport width", node("input")), height = resolutionField("Viewport height", node("input"));
  width.type = height.type = "number"; width.min = "320"; width.max = "2560"; height.min = "240"; height.max = "1600";
  width.value = "1280"; height.value = "720";
  let resolutionDraft = false, resizing = false;
  preset.addEventListener("change", () => {
    resolutionDraft = true;
    if (preset.value !== "custom") [width.value, height.value] = preset.value.split("x");
  });
  for (const input of [width, height]) input.addEventListener("input", () => { resolutionDraft = true; preset.value = "custom"; });
  const applyResolution = button(resolutionFields, "Apply resolution", () => {
    if (!controller.getState().canInput || resizing) return;
    direct.reset(); keyboard.value = ""; resizing = true;
    void controller.input({ action: "resize", width: Number(width.value), height: Number(height.value) }).then((accepted) => {
      if (accepted) resolutionDraft = false;
    }).finally(() => { resizing = false; applyResolution.disabled = !controller.getState().canInput; });
  });
  const resolutionNote = node("p", "Viewport size in CSS pixels. Take control to apply.", "field-note");
  resolutionNote.append(node("span", " Drag the bottom-left corner to resize the preview and pane.", "browser-desktop-hint"));
  const actions = node("fieldset"); actions.append(node("legend", "Human browser input"));
  function field(label, el) { const wrap = node("label", label); wrap.append(el); actions.append(wrap); return el; }
  const refs = field("Accessibility reference", node("select"));
  refs.setAttribute("aria-label", "Accessibility reference");
  const click = button(actions, "Click reference", () => void controller.input({ action: "click", ref: refs.value }));
  const text = field("Fill text", node("textarea")); text.maxLength = 10000;
  const fill = button(actions, "Fill reference", () => void controller.input({ action: "fill", ref: refs.value, text: text.value }));
  const key = field("Key combination (e.g. Enter or Control+a)", node("input")); key.maxLength = 64;
  button(actions, "Send key", () => void controller.input({ action: "press", key: key.value }));
  const direction = field("Scroll direction", node("select"));
  for (const value of ["down", "up", "left", "right"]) { const option = node("option", value); option.value = value; direction.append(option); }
  const amount = field("Scroll amount", node("input")); amount.type = "number"; amount.min = "1"; amount.max = "2000"; amount.value = "500";
  button(actions, "Scroll", () => void controller.input({ action: "scroll", direction: direction.value, amount: Number(amount.value) }));
  const url = field("Navigate to HTTP(S) URL", node("input")); url.type = "url"; url.maxLength = 4096;
  button(actions, "Open URL", () => void controller.input({ action: "open", url: url.value }));
  for (const action of ["back", "forward", "reload"]) button(actions, action[0].toUpperCase() + action.slice(1), () => void controller.input({ action }));
  for (const input of [text, key, url]) { input.autocomplete = "off"; input.spellcheck = false; }
  const advanced = node("details"); advanced.append(node("summary", "Reference and navigation controls"), hint, actions);
  panel.append(identityLabel, identityHint, notice, tabBar, addressBar, viewport, age, previewOptions, directHint, resolutionFields, resolutionNote, advanced); root.replaceChildren(panel);
  let shownFrame, frozenPreview, shownRefs = "", shownIdentity = "default", shownIdentities = "";
  let direct, wheelX = 0, wheelY = 0;
  const now = options.now || monotonicNow;
  const controller = createBrowserController({ visible: !doc.hidden, ...options, initialIdentity: options.viewState?.identity, now, onChange(state) {
    if (shownIdentity !== state.identity) {
      shownIdentity = state.identity;
      direct?.reset(); shownFrame = frozenPreview = null; shownRefs = "";
      image.removeAttribute("src"); image.hidden = true; refs.replaceChildren(); refs.value = "";
      address.value = keyboard.value = text.value = key.value = url.value = "";
      addressDraft = resolutionDraft = false; wheelX = wheelY = 0;
      width.value = "1280"; height.value = "720"; preset.value = "1280x720";
      direction.value = "down"; amount.value = "500"; dimensions.textContent = "";
      viewport.style.aspectRatio = "";
    }
    const inventory = JSON.stringify(state.identities);
    if (shownIdentities !== inventory) {
      shownIdentities = inventory; identitySelect.replaceChildren();
      for (const entry of state.identities) {
        const option = node("option", entry.name); option.value = entry.name; identitySelect.append(option);
      }
    }
    identitySelect.value = state.identity; identitySelect.disabled = !state.canSwitchIdentity;
    const noticeText = state.status?.recording ? `● Recording ${state.status.recording} · ${state.message}` : state.message;
    if (notice.textContent !== noticeText) notice.textContent = noticeText;
    acquire.disabled = !state.canAcquire; release.disabled = !state.canRelease;
    acquire.textContent = state.pendingOperation === "acquire" ? "Taking control…" : "Take control";
    controls.setAttribute("data-held", String(state.held));
    applyResolution.disabled = !state.canInput || resizing;
    for (const control of navigation) control.disabled = !state.canInput;
    address.readOnly = !state.held;
    if (!state.held) { addressDraft = false; address.value = state.status?.ready ? state.frame?.url || shownFrame?.url || "" : ""; }
    actions.disabled = !state.canInput;
    keyboard.disabled = !state.held || state.disposed;
    if (keyboard.disabled) { keyboard.value = ""; wheelX = wheelY = 0; }
    image.setAttribute("data-interactive", String(state.canInput));
    // A control request consumes the actionable frame, but need not blank the
    // preview or reset a reference the operator is using on every lease renewal.
    // A suspended pane can show its last pixels while reconnecting, but never
    // keep a frame binding or refs, or display them after failed revalidation.
    if (frozenPreview && (state.frame || state.disposed || state.previewFailed || (state.status
      ? !state.status.ready || state.status.browserSessionId !== frozenPreview.browserSessionId
      : !state.awaitingStatus))) {
      if (shownFrame === frozenPreview) shownFrame = null;
      frozenPreview = null;
    }
    const preview = state.frame || frozenPreview || (!state.disposed && state.status?.ready && shownFrame?.browserSessionId === state.status.browserSessionId ? shownFrame : null);
    const tabs = preview?.tabs ?? [];
    if (activeTab && activeTab !== tabs.find(t => t.active)?.tabId) {
      direct?.reset(); wheelX = wheelY = 0;
      addressDraft = false; address.value = preview?.url || "";
      keyboard.value = refs.value = text.value = key.value = url.value = "";
    }
    renderTabs(tabs, state.canInput);
    direct?.update(state);
    const stale = preview && now() >= state.frameDeadline;
    image.setAttribute("data-stale", String(Boolean(stale)));
    age.textContent = !preview ? "Waiting for browser preview…" : stale ? "Preview is stale · waiting for a fresh frame." : state.pendingOperation === "acquire" ? "Taking control…" : state.held ? "Live · you have control" : "Live · viewing browser";
    if (state.frame) {
      if (shownFrame && (shownFrame.width !== state.frame.width || shownFrame.height !== state.frame.height)) wheelX = wheelY = 0;
      if (!addressDraft && doc.activeElement !== address) address.value = state.frame.url || "";
      const size = `${state.frame.width}x${state.frame.height}`;
      viewport.style.aspectRatio = `${state.frame.width} / ${state.frame.height}`;
      dimensions.textContent = `${state.frame.width} × ${state.frame.height} CSS pixels`;
      if (!resolutionDraft) {
        width.value = String(state.frame.width); height.value = String(state.frame.height);
        preset.value = ["1280x720", "1920x1080", "1440x900", "1366x768", "768x1024", "390x844", "360x800"].includes(size) ? size : "custom";
      }
    }
    if (shownFrame !== preview || (!preview && !image.hidden)) {
      if (preview) {
        if (shownFrame?.data !== preview.data || image.hidden) image.src = `data:image/jpeg;base64,${preview.data}`;
        image.hidden = false;
      } else { image.removeAttribute("src"); image.hidden = true; }
      shownFrame = preview;
      // Do not disturb keyboard selection on each 1fps poll if the complete
      // reference inventory is unchanged. Any inventory change resets selection.
      const nextRefs = preview ? JSON.stringify(preview.refs) : "";
      if (shownRefs !== nextRefs) {
        shownRefs = nextRefs;
        refs.replaceChildren();
        const placeholder = node("option", "Choose a current-frame reference"); placeholder.value = ""; refs.append(placeholder);
        for (const ref of preview?.refs || []) { const option = node("option", `${ref.ref} · ${ref.role} · ${ref.name}`); option.value = ref.ref; refs.append(option); }
        refs.value = "";
      }
    }
    if (!state.held) refs.value = "";
    click.disabled = fill.disabled = !state.canInput || !refs.value;
  } });
  direct = createPreviewInput({ getState: controller.getState, send: controller.input,
    now, ...(options.setTimer ? { setTimer: options.setTimer } : {}), ...(options.clearTimer ? { clearTimer: options.clearTimer } : {}),
    onStatus(message) { directHint.textContent = message || directHelp; } });
  image.addEventListener("click", (event) => {
    const state = controller.getState();
    if (!state.canInput) return;
    const point = previewPoint(state.frame, image.getBoundingClientRect(), event.clientX, event.clientY);
    if (point && direct.click(point.x, point.y)) { keyboard.value = ""; keyboard.focus({ preventScroll: true }); }
  });
  image.addEventListener("wheel", (event) => {
    const state = controller.getState();
    if (!state.held || state.disposed || event.ctrlKey) return;
    const movement = previewWheel(event, state.frame || shownFrame, image.getBoundingClientRect());
    if (!movement) return;
    event.preventDefault();
    wheelX += movement.deltaX; wheelY += movement.deltaY;
    const deltaX = Math.trunc(wheelX), deltaY = Math.trunc(wheelY);
    wheelX -= deltaX; wheelY -= deltaY;
    if (deltaX || deltaY) direct.wheel(movement.x, movement.y, deltaX, deltaY);
  }, { passive: false });
  const insertText = () => { const value = keyboard.value; keyboard.value = ""; if (value) direct.type(value); };
  keyboard.addEventListener("input", (event) => { if (!event.isComposing) insertText(); });
  keyboard.addEventListener("compositionend", insertText);
  keyboard.addEventListener("paste", (event) => { event.preventDefault(); direct.type(event.clipboardData?.getData("text/plain") || ""); keyboard.value = ""; });
  keyboard.addEventListener("beforeinput", (event) => {
    const key = { deleteContentBackward: "Backspace", deleteContentForward: "Delete", insertLineBreak: "Enter", insertParagraph: "Enter" }[event.inputType];
    if (key && !event.isComposing) { event.preventDefault(); direct.press(key); }
  });
  keyboard.addEventListener("keydown", (event) => {
    if (event.isComposing || event.key === "Process" || event.key === "Unidentified") return;
    if (event.getModifierState?.("AltGraph")) return;
    const special = { Enter: "Enter", Tab: "Tab", Backspace: "Backspace", Delete: "Delete", Escape: "Escape", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown" }[event.key];
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return; // Native paste event supplies text.
    if (special || ((event.ctrlKey || event.metaKey) && /^[A-Za-z0-9 ]$/.test(event.key))) {
      event.preventDefault();
      direct.press([...(event.ctrlKey || event.metaKey ? ["Control"] : []), ...(event.altKey ? ["Alt"] : []), ...(event.shiftKey ? ["Shift"] : []), special || event.key.toLowerCase()].join("+"));
    }
  });
  refs.addEventListener("change", () => { click.disabled = fill.disabled = !controller.getState().canInput || !refs.value; });
  // Restore presentation only, after the mode controls have been initialized.
  // Never hydrate frames, leases, navigation or input drafts from viewState.
  const initialView = options.viewState;
  setViewMode(["normal", "expanded", "fullscreen"].includes(initialView?.mode) ? initialView.mode : "normal");
  viewport.style.height = typeof initialView?.height === "string" ? initialView.height : "";
  controller.start();
  return {
    setVisible(visible) { if (!visible) stopResize(); controller.setVisible(visible); },
    suspend() {
      stopResize(); direct.reset();
      if (shownFrame && shownFrame !== frozenPreview) {
        const { browserSessionId, data, width, height } = shownFrame;
        frozenPreview = { browserSessionId, data, width, height };
      }
      addressDraft = resolutionDraft = false;
      address.value = keyboard.value = text.value = key.value = url.value = "";
      width.value = String(frozenPreview?.width ?? 1280); height.value = String(frozenPreview?.height ?? 720);
      const size = `${width.value}x${height.value}`;
      preset.value = [...preset.children].some(option => option.value === size) ? size : "custom";
      direction.value = "down"; amount.value = "500";
      controller.setVisible(false);
    },
    getViewState() { return { mode: viewMode, height: viewport.style.height, identity: controller.getViewIdentity() }; },
    dispose() { stopResize(); direct.dispose(); controller.dispose(); shownFrame = frozenPreview = null; shownRefs = ""; image.removeAttribute("src"); address.value = keyboard.value = text.value = key.value = url.value = ""; root.replaceChildren(); } };
}
