import { randomUUID } from "node:crypto";

// Private fd-only protocol. Never forward exception messages from either peer.
export const BROWSER_OPERATION_TIMEOUT_MS = 8000;
export const BROWSER_REQUEST_TIMEOUT_MS = 10000;

const MAX_RECORD = 1024 * 1024;
const MAX_BACKLOG = 2 * MAX_RECORD;
const OPERATIONS = new Set(["status", "frame", "acquire", "renew", "release", "input"]);
const MESSAGES = Object.freeze({
  browser_unavailable: "Browser bridge is unavailable",
  browser_busy: "Browser is busy",
  browser_control_held: "Browser control is held",
  browser_lease_invalid: "Browser lease is invalid",
  browser_frame_stale: "Browser frame is stale",
  invalid_browser_request: "Invalid browser request",
  browser_session_changed: "Browser session changed",
  browser_failed: "Browser operation failed",
  browser_evidence_failed: "browser_evidence_failed",
  browser_evidence_limit: "browser_evidence_limit",
});
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value, expected) => object(value) && Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
const text = (value, max) => typeof value === "string" && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const nativeId = (value) => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
function safeError(code) {
  if (typeof code !== "string" || !Object.hasOwn(MESSAGES, code)) code = "browser_failed";
  return Object.assign(new Error(MESSAGES[code]), { code });
}
function requestShape(value) {
  return keys(value, ["version", "type", "id", "nativeSessionId", "operation", "payload", "principal"])
    && value.version === 1 && value.type === "request" && text(value.id, 128) && value.id.length > 0
    && nativeId(value.nativeSessionId) && OPERATIONS.has(value.operation) && object(value.payload) && text(value.principal, 256);
}
function responseShape(value) {
  return value?.version === 1 && value.type === "response" && text(value.id, 128) && value.id.length > 0
    && (value.ok === true ? keys(value, ["version", "type", "id", "ok", "data"])
      : value.ok === false && keys(value, ["version", "type", "id", "ok", "error"])
        && keys(value.error, ["code", "message"]) && typeof value.error.code === "string"
        && Object.hasOwn(MESSAGES, value.error.code) && text(value.error.message, 512));
}

function transport(stream, onRecord, onClose) {
  let closed = false;
  let buffer = Buffer.alloc(0);
  const close = () => {
    if (closed) return;
    closed = true;
    buffer = Buffer.alloc(0);
    onClose();
    stream.destroy();
  };
  stream.on("error", close);
  stream.on("end", close);
  stream.on("close", close);
  stream.on("data", (chunk) => {
    if (closed) return;
    // Scan each chunk before concatenation, never retain an oversized record.
    chunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (!closed && start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf === -1 ? chunk.length : lf;
      const part = chunk.subarray(start, end);
      if (buffer.length + part.length > MAX_RECORD || part.includes(13)) return close();
      buffer = Buffer.concat([buffer, part]);
      if (lf === -1) break;
      try {
        const record = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer));
        buffer = Buffer.alloc(0);
        onRecord(record);
      } catch { close(); }
      start = lf + 1;
    }
  });
  return {
    close,
    get closed() { return closed; },
    write(record) {
      if (closed || stream.destroyed || stream.writableEnded) { close(); return false; }
      try {
        const encoded = JSON.stringify(record);
        const size = Buffer.byteLength(encoded);
        if (size > MAX_RECORD || stream.writableLength + size + 1 > MAX_BACKLOG) { close(); return false; }
        stream.write(`${encoded}\n`, (error) => { if (error) close(); });
        return true;
      } catch { close(); return false; }
    },
  };
}

export function createBrowserClient(stream, { timeoutMs = BROWSER_REQUEST_TIMEOUT_MS, maxPending = 4, receiveEvidence } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > BROWSER_REQUEST_TIMEOUT_MS
    || !Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 4) throw new TypeError("Invalid browser channel limits");
  const pending = new Map();
  const wire = transport(stream, (record) => {
    // Reverse direction, never multiplexed onto Pi RPC stdout. One bounded
    // chunk in flight; acknowledgements cannot satisfy a control request.
    if (receiveEvidence && record?.type === "evidence" && record.version === 1 && nativeId(record.id)) {
      const ack = { type: "evidence_ack", version: 1, id: record.id };
      try { ack.data = receiveEvidence(record); }
      catch (error) { ack.error = error.message === "browser_evidence_limit" ? error.message : "browser_evidence_failed"; }
      wire.write(ack);
      return;
    }
    if (!responseShape(record) || !pending.has(record.id)) return wire.close();
    const entry = pending.get(record.id);
    pending.delete(record.id);
    clearTimeout(entry.timer);
    if (record.ok) entry.resolve(record.data);
    else entry.reject(safeError(record.error.code));
  }, () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(safeError("browser_unavailable")); }
    pending.clear();
  });
  return {
    request(nativeSessionId, operation, payload = {}, principal = "") {
      if (wire.closed) return Promise.reject(safeError("browser_unavailable"));
      const record = { version: 1, type: "request", id: randomUUID(), nativeSessionId, operation, payload, principal };
      if (!requestShape(record)) return Promise.reject(safeError("invalid_browser_request"));
      if (pending.size >= maxPending) return Promise.reject(safeError("browser_busy"));
      return new Promise((resolve, reject) => {
        // Timeout closes the whole bridge: a timed-out mutation must never be
        // reused, and EOF aborts the peer handler/lease. No wire cancellation API.
        const timer = setTimeout(() => wire.close(), timeoutMs);
        timer.unref?.();
        pending.set(record.id, { resolve, reject, timer });
        wire.write(record);
      });
    },
    close: wire.close,
    get closed() { return wire.closed; },
    get pendingCount() { return pending.size; },
  };
}

export function serveBrowserChannel(stream, handler) {
  const pending = new Map();
  let sending;
  const wire = transport(stream, (record) => {
    if (sending && record?.type === "evidence_ack" && record.version === 1 && record.id === sending.id) {
      if (record.error) sending.reject(safeError(record.error));
      else sending.resolve(record.data);
      sending = undefined;
      return;
    }
    if (!requestShape(record) || pending.has(record.id)) return wire.close();
    if (pending.size >= 4) {
      wire.write({ version: 1, type: "response", id: record.id, ok: false, error: { code: "browser_busy", message: MESSAGES.browser_busy } });
      return;
    }
    const controller = new AbortController();
    // Soft cancellation asks work to release its authority, but only settlement
    // permits a response. Uncooperative work still closes the bridge at the hard deadline.
    const workTimer = setTimeout(() => controller.abort(safeError("browser_failed")), BROWSER_OPERATION_TIMEOUT_MS);
    const timer = setTimeout(() => wire.close(), BROWSER_REQUEST_TIMEOUT_MS);
    workTimer.unref?.();
    timer.unref?.();
    pending.set(record.id, { controller, timer, workTimer });
    const { nativeSessionId, operation, payload, principal } = record;
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw safeError("browser_unavailable");
      return handler({ nativeSessionId, operation, payload, principal }, controller.signal);
    }).then((data) => {
      if (wire.closed) return;
      if (controller.signal.aborted) {
        wire.write({ version: 1, type: "response", id: record.id, ok: false, error: { code: "browser_failed", message: MESSAGES.browser_failed } });
      } else {
        wire.write({ version: 1, type: "response", id: record.id, ok: true, data: data ?? null });
      }
    }, (error) => {
      if (wire.closed) return;
      const safe = safeError(controller.signal.aborted ? "browser_failed" : error?.code);
      wire.write({ version: 1, type: "response", id: record.id, ok: false, error: { code: safe.code, message: safe.message } });
    }).finally(() => { clearTimeout(workTimer); clearTimeout(timer); pending.delete(record.id); });
  }, () => {
    sending?.reject(safeError("browser_evidence_failed"));
    sending = undefined;
    for (const { controller, timer, workTimer } of pending.values()) {
      clearTimeout(workTimer);
      clearTimeout(timer);
      controller.abort(safeError("browser_unavailable"));
    }
    pending.clear();
  });
  return {
    close: wire.close,
    async evidence(binding, bytes, signal) {
      if (wire.closed || sending || !bytes.length) throw safeError("browser_evidence_failed");
      const timer = setTimeout(wire.close, 5000);
      const step = 192 * 1024;
      try {
        let result;
        for (let offset = 0; offset < bytes.length; offset += step) {
          signal.throwIfAborted();
          if (wire.closed) throw safeError("browser_evidence_failed");
          const id = randomUUID();
          result = await new Promise((resolve, reject) => {
            sending = { id, resolve, reject };
            wire.write({ ...(offset ? {} : binding), version: 1, type: "evidence", nativeSessionId: binding.nativeSessionId,
              id, offset, size: bytes.length, data: bytes.toString("base64", offset, offset + step) });
          });
        }
        signal.throwIfAborted();
        if (!nativeId(result?.id) || result.version !== 1 || result.kind !== binding.kind || result.bytes !== bytes.length) throw safeError("browser_evidence_failed");
        return result;
      } finally { clearTimeout(timer); }
    },
  };
}
