import { constants } from "node:fs";
import { open, opendir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

export const TASK_ID_RE = /^pi-workflow-[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ENTRIES = 10_000;

// Never take paths or task IDs from usage tool arguments, prose or generic tool results.
export function workflowTasks(entries, progress = new Map(), nativeId) {
  const tasks = new Map();
  function add(id, role) {
    if (typeof id !== "string" || !TASK_ID_RE.test(id)) return;
    if (!tasks.has(id)) tasks.set(id, { taskId: id });
    if (typeof role === "string") tasks.get(id).role = role.slice(0, 128);
  }
  for (const { type, message } of entries) {
    if (type !== "message") continue;
    if (message?.role === "toolResult" && message.toolName === "task") {
      for (const list of [message.details?.results, message.details?.jobs]) {
        if (Array.isArray(list)) for (const item of list) add(item?.taskId, item?.role);
      }
    } else if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const call of message.content) {
        if (call?.type !== "toolCall" || call.name !== "task") continue;
        const pending = progress.get(call.id);
        if (pending && pending.nativeSessionId === nativeId) for (const id of pending.taskIds) add(id);
      }
    }
  }
  return tasks;
}

// Scan once per snapshot; pin the approved directory during traversal on Linux.
// Consume one file at a time and bound total work even with many parallel jobs.
export async function visitTaskHistories({ sessionDir, cwd }, tasks, maxBytes, visit) {
  if (!tasks.size) return;
  if (!sessionDir) throw new Error("history unavailable");
  const root = resolve(sessionDir);
  if (await realpath(root) !== root) throw new Error("symlink directory");
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const base = process.platform === "linux" ? `/proc/self/fd/${directory.fd}` : root;
    const files = new Map();
    let visited = 0, budget = Math.max(maxBytes, 128 * 1024 * 1024);
    for await (const entry of await opendir(base)) {
      if (++visited > MAX_ENTRIES) throw new Error("too many files");
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const id = entry.name.slice(entry.name.lastIndexOf("_") + 1, -6);
      if (tasks.has(id) && TASK_ID_RE.test(id) && entry.name.endsWith(`_${id}.jsonl`)) {
        files.set(id, files.has(id) ? null : entry.name);
      }
    }
    for (const [id, name] of files) {
      if (!name) continue;
      let handle, records;
      try {
        handle = await open(join(base, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || info.size > budget) continue;
        budget -= info.size;
        const buffer = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) throw new Error("history truncated");
          offset += bytesRead;
        }
        const end = buffer.lastIndexOf(10);
        if (end < 0) continue;
        const lines = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end)).split("\n");
        if (lines.length > MAX_ENTRIES + 1) continue;
        const [header, ...entries] = lines.map(line => JSON.parse(line));
        if (header.type !== "session" || header.version !== 3 || header.id !== id || header.cwd !== cwd) continue;
        records = { header, entries, partial: end !== info.size - 1 };
      } catch { continue; }
      finally { await handle?.close(); }
      await visit(id, records);
    }
    if (await realpath(root) !== root) throw new Error("directory changed");
    const current = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const a = await directory.stat(), b = await current.stat();
      if (a.dev !== b.dev || a.ino !== b.ino) throw new Error("directory changed");
    } finally { await current.close(); }
  } finally { await directory.close(); }
}

function empty() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
}

// Match Pi getSessionStats: all persisted entries, not just messages currently
// in the model's context. A resumed task has one cumulative transcript.
export async function sessionUsage({ entries, tasks, profile, maxBytes = 16 * 1024 * 1024 }) {
  const models = new Map(), total = empty(), main = empty();
  let incomplete = false;
  function count(records, target) {
    for (const entry of records) {
      const source = entry?.type === "message" ? entry.message : entry;
      const assistant = entry?.type === "message" && source?.role === "assistant";
      if (!(assistant || (entry?.type === "message" && source?.role === "toolResult")
        || ["usage", "compaction", "branch_summary"].includes(entry?.type))) continue;
      const u = source.usage;
      if (!u) {
        if (assistant || entry.type === "usage") incomplete = true;
        continue;
      }
      const model = typeof source.provider === "string" && typeof (source.responseModel ?? source.model) === "string"
        ? `${source.provider}/${source.responseModel ?? source.model}`.slice(0, 256) : "Tools / summaries";
      if (!models.has(model)) models.set(model, { model, ...empty() });
      const row = empty();
      for (const field of ["input", "output", "cacheRead", "cacheWrite"]) {
        const n = u[field];
        if (Number.isSafeInteger(n) && n >= 0) {
          row[field] = n;
          row.totalTokens += n;
        } else if (n !== undefined || field === "input" || field === "output") incomplete = true;
      }
      if (Number.isFinite(u.cost?.total) && u.cost.total >= 0) row.cost = u.cost.total;
      else incomplete = true;
      for (const dest of [target, total, models.get(model)]) for (const key of Object.keys(row)) dest[key] += row[key];
    }
  }
  count(entries, main);
  const children = new Map(Array.from(tasks, ([id, item]) => [id, { ...item, ...empty(), unavailable: true }]));
  try {
    await visitTaskHistories(profile, tasks, maxBytes, (id, { entries, partial }) => {
      const child = children.get(id);
      delete child.unavailable;
      if (partial) incomplete = true;
      count(entries, child);
    });
  } catch { incomplete = true; }
  const rows = [...children.values()];
  return { main, children: rows, models: [...models.values()], total, incomplete: incomplete || rows.some(row => row.unavailable) };
}
