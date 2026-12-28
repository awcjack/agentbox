import { createHash } from "node:crypto";
import { conversationBranch, withNativeHistory } from "./history.mjs";

const MAX_FILE = 64 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const CURSOR = /^(0|[1-9]\d{0,4})\.[\w-]{43}$/;
const decoder = new TextDecoder("utf8", { fatal: true });

export class PageError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function tooLarge() {
  throw new PageError(413, "history_too_large", "The history or a message exceeds the browsing limit.");
}

// Keep offsets, not the payloads of old tool calls and images. Pi appends
// newline-terminated entries; a partial final write isn't committed yet.
async function buildOffsets(handle, size, profileName, id) {
  if (size > MAX_FILE) tooLarge();
  const entries = [];
  const hash = createHash("sha256").update(JSON.stringify([profileName, id]));
  let start = 0, position = 0, parts = [], header = false;
  while (position < size) {
    const chunk = Buffer.alloc(Math.min(128 * 1024, size - position));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (!bytesRead) throw new Error("history shortened");
    let from = 0;
    for (let i = chunk.indexOf(10); i >= 0 && i < bytesRead; i = chunk.indexOf(10, from)) {
      if (position + i - start > 32 * 1024 * 1024) tooLarge();
      const tail = chunk.subarray(from, i);
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      parts = [];
      if (!header) {
        hash.update(line);
        header = true;
      } else if (line.length) {
        if (entries.length >= MAX_ENTRIES) tooLarge();
        const entry = JSON.parse(decoder.decode(line));
        if (typeof entry.id !== "string" || entry.id.length > 256 || (entry.parentId?.length ?? 0) > 256
          || typeof entry.type !== "string" || entry.type.length > 256) throw new Error("invalid entry");
        entries.push({ id: entry.id, parentId: entry.parentId, type: entry.type,
          start, length: line.length, digest: createHash("sha256").update(line).digest() });
      }
      from = i + 1;
      start = position + from;
    }
    if (from < bytesRead) parts.push(chunk.subarray(from, bytesRead));
    position += bytesRead;
  }
  if (!header) throw new Error("incomplete header");
  const branch = conversationBranch({ entries, leafId: entries.at(-1)?.id ?? null });
  // Bind each boundary to the actual branch prefix, not just an entry ID or
  // byte offset. Appends preserve cursors; edits, compactions and forks don't.
  for (const entry of branch) if (entry.type === "compaction") hash.update(entry.digest);
  const messages = [], cursors = [`0.${hash.copy().digest("base64url")}`];
  for (const entry of branch) {
    hash.update(entry.digest);
    if (entry.type !== "message") continue;
    messages.push({ start: entry.start, length: entry.length });
    cursors.push(`${messages.length}.${hash.copy().digest("base64url")}`);
  }
  return { messages, cursors };
}

export function createHistoryPages(maxBytes) {
  const cache = new Map();
  return async (profile, profileName, id, params) => {
    const after = params.get("after"), before = params.get("before"), limit = params.get("limit") ?? "50";
    const cursor = after ?? before;
    if ((after !== null && before !== null) || (cursor !== null && !CURSOR.test(cursor))
      || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100) {
      throw new PageError(400, "invalid_page", "Use one cursor (after or before) and a limit of 1–100.");
    }
    return withNativeHistory(profile, id, async ({ handle, version, verify, info }) => {
      const key = `${profileName}:${id}`;
      let offsets = cache.get(key);
      if (offsets?.version !== version) offsets = { version, ...await buildOffsets(handle, info.size, profileName, id) };
      const { messages, cursors } = offsets;
      const boundary = cursor === null ? messages.length : Number(cursor.split(".")[0]);
      if (cursor !== null && cursor !== cursors[boundary]) {
        throw new PageError(409, "history_reset", "The conversation changed. Fetch a new page without a cursor.");
      }
      const page = [];
      let start = boundary, end = boundary, bytes = 0;
      while (page.length < Number(limit) && (after ? end < messages.length : start > 0)) {
        const offset = messages[after ? end : start - 1];
        if (bytes + offset.length > maxBytes) {
          if (!page.length) tooLarge();
          break;
        }
        const buffer = Buffer.alloc(offset.length);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset.start);
        if (bytesRead !== buffer.length) throw new Error("incomplete message");
        const { id: entryId, parentId, message } = JSON.parse(decoder.decode(buffer));
        if (!message || typeof message.role !== "string") throw new Error("invalid message");
        page.push({ entryId, parentId, message });
        bytes += offset.length;
        if (after) end++; else start--;
      }
      await verify();
      cache.delete(key);
      cache.set(key, offsets);
      if (cache.size > 8) cache.delete(cache.keys().next().value);
      return { nativeSessionId: id, version, messages: after ? page : page.reverse(),
        before: cursors[start], after: cursors[end], hasOlder: start > 0, hasNewer: end < messages.length };
    });
  };
}
