import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const MiB = 1024 * 1024;
const TTL = 15 * 60_000;
const limit = () => { throw new Error("browser_evidence_limit"); };
const invalid = () => { throw new Error("browser_evidence_failed"); };

// Only fd 3 may stage bytes. Neither the browser registry, Pi stdout nor a
// workspace path is a source. Charge even incomplete transfers to both quotas.
export function createEvidenceStore(now) {
  let total = 0;
  return function bind(nativeSessionId, owner) {
    const items = new Map();
    let used = 0, pending, closed = false;
    function release(item) {
      if (!item || !items.delete(item.id)) return;
      if (pending === item) pending = undefined;
      clearTimeout(item.timer);
      used -= item.bytes.length;
      total -= item.bytes.length;
    }
    function expire(item, ms) {
      clearTimeout(item.timer);
      item.until = now() + ms;
      item.timer = setTimeout(() => release(item), ms);
      item.timer.unref();
    }
    function sweep() {
      for (const item of items.values()) if (item.until <= now()) release(item);
    }
    function receive(record) {
      sweep();
      if (closed || record.nativeSessionId !== nativeSessionId) invalid();
      const { offset, size, kind, durationMs, toolCallId, browserSessionId, identity, data } = record;
      if (offset === 0) {
        if (pending) release(pending);
        const video = kind === "recording";
        if ((!video && kind !== "screenshot") || !Number.isSafeInteger(size) || size < 4
          || typeof toolCallId !== "string" || !toolCallId.length || toolCallId.length > 4096
          || typeof browserSessionId !== "string" || !/^a[0-9a-f]{24}$/.test(browserSessionId)
          || typeof identity !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(identity)
          || (video ? !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 60000 : durationMs !== undefined)) invalid();
        if (items.size >= 16 || size > (video ? 10 * MiB : 600 * 1024) || used + size > 32 * MiB || total + size > 128 * MiB) limit();
        pending = { id: randomUUID(), bytes: Buffer.alloc(size), offset, kind, durationMs, toolCallId, browserSessionId, identity };
        items.set(pending.id, pending);
        total += size; used += size;
        expire(pending, 15000);
      }
      const item = pending;
      if (!item || item.meta || offset !== item.offset || typeof data !== "string" || !data.length || data.length > 262144) invalid();
      const chunk = Buffer.from(data, "base64");
      if (chunk.toString("base64") !== data || offset + chunk.length > item.bytes.length) invalid();
      item.offset += chunk.copy(item.bytes, offset);
      if (item.offset < item.bytes.length) return null;
      const video = item.kind === "recording";
      if (video ? item.bytes.readUInt32BE() !== 0x1a45dfa3
        : item.bytes.readUInt16BE() !== 0xffd8 || item.bytes.readUInt16BE(item.offset - 2) !== 0xffd9) invalid();
      item.meta = { version: 1, id: item.id, kind: item.kind, mimeType: video ? "video/webm" : "image/jpeg",
        bytes: item.offset, ...(video ? { durationMs: item.durationMs } : {}), delivery: "rpc", expiresAt: new Date(now() + TTL).toISOString() };
      return item.meta;
    }
    return {
      owner,
      receive,
      // Never let a forged event register bytes. Completion must match the
      // extension's pending transfer, including its call and incarnation.
      confirm(record) {
        sweep();
        const item = pending, details = record.result?.details, browser = details?.browser;
        if (!item || item.toolCallId !== record.toolCallId) return false;
        if (!item.meta || record.toolName !== "browser" || record.isError !== false || browser?.delegated !== false
          || browser.nativeSessionId !== nativeSessionId || browser.ownerSessionId !== nativeSessionId
          || browser.browserSessionId !== item.browserSessionId || browser.identity !== item.identity
          || !isDeepStrictEqual(item.meta, details.evidence)) { release(item); return false; }
        pending = undefined;
        expire(item, Date.parse(item.meta.expiresAt) - now());
        return true;
      },
      get(id) { sweep(); const item = items.get(id); return item !== pending ? item : undefined; },
      release,
      retained() { sweep(); return items.size > 0; },
      dispose() { closed = true; for (const item of items.values()) release(item); },
    };
  };
}
