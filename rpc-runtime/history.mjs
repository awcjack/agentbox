import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, opendir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { visitTaskHistories, workflowTasks } from "./usage.mjs";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { containsFolder } from "./folders.mjs";
import { messageTitle } from "./web/session-title.mjs";

// Pi currently creates UUIDv7 IDs; older persisted conversations use UUIDv4.
export const NATIVE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WINDOW_BYTES = 64 * 1024;
const MAX_ENTRIES = 10_000;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Pi 0.84.2 SessionManager v3: parentId selects the branch; the last
// serialized entry becomes the leaf on open. Never truncate the source file.
export function conversationBranch(data, { skipIncomplete = false } = {}) {
  if (!data || !Array.isArray(data.entries) || !(data.leafId === null || typeof data.leafId === "string")) {
    throw new Error("invalid Pi entries snapshot");
  }
  const byId = new Map();
  for (const entry of data.entries) {
    if (!entry || typeof entry.id !== "string" || !entry.id || byId.has(entry.id)
      || typeof entry.type !== "string" || entry.type === "session"
      || !(entry.parentId === null || typeof entry.parentId === "string")) {
      throw new Error("invalid or duplicate Pi entry");
    }
    byId.set(entry.id, entry);
  }
  const branch = [], seen = new Set();
  let id = data.leafId;
  while (id !== null) {
    const entry = byId.get(id);
    // A skipped record can break the ancestry. Never authorize tasks from
    // just the surviving suffix of a legacy conversation.
    if (!entry && skipIncomplete) return [];
    if (!entry || seen.has(id)) throw new Error("broken Pi branch");
    seen.add(id);
    branch.push(entry);
    id = entry.parentId;
  }
  return branch.reverse();
}

export function conversationDraft(message) {
  if (typeof message.content === "string") return { text: message.content, images: [] };
  if (!Array.isArray(message.content)) throw new Error("unsupported user message content");
  const text = [], images = [];
  for (const block of message.content) {
    if (block?.type === "text" && typeof block.text === "string") text.push(block.text);
    else if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      images.push({ type: "image", data: block.data, mimeType: block.mimeType });
    } else throw new Error("unsupported user message content");
  }
  return { text: text.join("\n"), images };
}

async function resolveSessionDirectory(path) {
  if (typeof path !== "string" || !path) return null;
  const resolved = resolve(path);
  if (!(await lstat(resolved)).isDirectory()) return null;
  return realpath(resolved);
}

async function historyDirectory(profile) {
  if (typeof profile.sessionDir !== "string" || !profile.sessionDir) return null;
  return resolveSessionDirectory(profile.sessionDir);
}

// Primary sessionDir plus any orphan project folders folded into default when
// their workspace directories are currently missing.
async function historyDirectories(profile) {
  const paths = [];
  if (typeof profile.sessionDir === "string" && profile.sessionDir) paths.push(profile.sessionDir);
  if (Array.isArray(profile.extraSessionDirs)) {
    for (const path of profile.extraSessionDirs) {
      if (typeof path === "string" && path) paths.push(path);
    }
  }
  const roots = [];
  const seen = new Set();
  for (const path of paths) {
    try {
      const root = await resolveSessionDirectory(path);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      roots.push(root);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return roots;
}

async function readHeader(handle, id, cwd, allowSubdirectories = false) {
  const info = await handle.stat();
  if (!info.isFile()) return null;
  const first = Buffer.alloc(Math.min(WINDOW_BYTES, info.size));
  const { bytesRead } = await handle.read(first, 0, first.length, 0);
  const lines = first.subarray(0, bytesRead).toString("utf8").split("\n");
  if (info.size > bytesRead) lines.pop();
  const header = JSON.parse(lines.shift());
  if (header?.type !== "session" || header.id !== id || !(header.cwd === cwd || (allowSubdirectories && containsFolder(header.cwd, cwd)))) return null;
  return { info, header, lines };
}

// Match Pi's loadEntriesFromFile on resume only. Skip whole malformed
// records, never strip NULs to turn damaged text into a task authorization.
// The session header is validated separately and must always be intact.
function resumeEntries(lines) {
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry) entries.push(entry);
  }
  return entries;
}

// Pi 1.5.2 treats a metadata-only history (e.g. revert before the first
// prompt) like a fresh session and appends its defaults on open. Capture the
// selected settings before launch. Normal conversations use Pi's native restore.
function metadataSelection({ info, header, lines }) {
  if (header.version !== 3 || info.size > WINDOW_BYTES) return undefined;
  try {
    const entries = resumeEntries(lines);
    if (entries.some(entry => ["message", "custom_message", "compaction", "branch_summary"].includes(entry.type))) return undefined;
    const branch = conversationBranch({ entries, leafId: entries.at(-1)?.id ?? null });
    const model = branch.findLast(entry => entry.type === "model_change");
    const thinking = branch.findLast(entry => entry.type === "thinking_level_change");
    if (typeof model?.provider !== "string" || typeof model.modelId !== "string") return undefined;
    const fast = entries.findLast(entry => entry.type === "custom" && entry.customType === "agentbox-fast-mode")?.data;
    return {
      model: { provider: model.provider, id: model.modelId },
      thinkingLevel: typeof thinking?.thinkingLevel === "string" ? thinking.thinkingLevel : undefined,
      fast: fast?.version === 1 && fast.sessionId === header.id && fast.enabled === true
        && fast.provider === model.provider && fast.modelId === model.modelId ? "on" : null,
    };
  } catch { return undefined; }
}

export async function resolveHistorySession(profile, id, { details = false, selection = false } = {}) {
  if (typeof id !== "string" || !NATIVE_SESSION_ID_RE.test(id)) return null;
  try {
    const roots = await historyDirectories(profile);
    if (!roots.length) return null;
    let match = null;
    for (const root of roots) {
      const directory = await opendir(root);
      let visited = 0;
      for await (const entry of directory) {
        if (entry.name === ".session-folders" && entry.isDirectory()) continue;
        // An incomplete scan cannot establish that a match is unique.
        if (++visited > MAX_ENTRIES) return null;
        if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.slice(-42, -6) !== id) continue;
        const path = join(root, entry.name);
        let handle;
        try {
          handle = await open(path, READ_FLAGS);
          const parsed = await readHeader(handle, id, profile.cwd, profile.allowSubdirectories);
          if (!parsed) continue;
          if (match) return null;
          match = details ? { path, cwd: parsed.header.cwd, ...(selection && { selection: metadataSelection(parsed) }) } : path;
        } catch { /* Corrupt, unreadable or replaced entries are not sessions. */ }
        finally { await handle?.close(); }
      }
    }
    return match;
  } catch { return null; }
}

// The profile directory and .families index stay supervisor-only. A sandbox
// can change its own transcript and files inside its task directory, never the
// names or destinations the supervisor uses for the next mount.
async function familyPath(root, id, create = false) {
  if (!NATIVE_SESSION_ID_RE.test(id) || await realpath(root) !== root) throw new Error("invalid family root");
  const families = join(root, ".families");
  if (create) await mkdir(families, { recursive: true, mode: 0o700 });
  if (!(await lstat(families)).isDirectory()) throw new Error("unsafe family index");
  return join(families, id.toLowerCase());
}

async function removeFamily(root, id) {
  try { await rm(await familyPath(root, id), { recursive: true, force: true }); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Snapshot authorized children, never link them: a fork must not write through
// to the original. Missing legacy files stay unavailable, not shared mounts.
async function copyTasks(source, target, cwd, entries, maxBytes, { moving = false, legacy = false } = {}) {
  const branch = conversationBranch({ entries, leafId: entries.at(-1)?.id ?? null }, { skipIncomplete: legacy });
  let copied = 0;
  await visitTaskHistories(source, workflowTasks(moving ? entries : branch), maxBytes, async (id, records) => {
    if (records.partial) return;
    const data = [{ ...records.header, cwd }, ...records.entries].map(line => JSON.stringify(line)).join("\n") + "\n";
    await writeFile(join(target, `child_${id}.jsonl`), data, { flag: "wx", mode: 0o600 });
    copied++;
  });
  // Moves remove the source directory. Never discard oversized, ambiguous,
  // partial or otherwise unrecognized files as a side effect of a move.
  if (moving) {
    for await (const _entry of await opendir(source.sessionDir)) {
      if (--copied < 0) throw new Error("not all task histories could be moved");
    }
    if (copied !== 0) throw new Error("source task directory changed");
  }
}

export async function preparePrivateHistory(profile, id, resumePath, maxBytes, fork) {
  const root = resumePath ? resolve(resumePath, "..") : profile.sessionDir;
  if (![profile.sessionDir, ...(profile.extraSessionDirs ?? [])].includes(root)) throw new Error("unapproved history root");
  const tasks = await familyPath(root, id, true);
  const timestamp = new Date().toISOString();
  const file = resumePath ?? join(root, `${id}.jsonl`);
  if (!resumePath) {
    await mkdir(tasks, { mode: 0o700 });
    const header = { type: "session", version: 3, id, timestamp, cwd: profile.cwd };
    await writeFile(file, JSON.stringify(header) + "\n", { flag: "wx", mode: 0o600 });
  } else {
    const existing = await lstat(tasks).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (existing && (!existing.isDirectory() || fork)) throw new Error("invalid family directory");
    if (!existing) {
      const temp = await mkdtemp(`${tasks}.new-`);
      try {
        if (fork) await copyTasks(fork.source, temp, profile.cwd, fork.entries, maxBytes, { moving: fork.moving });
        else {
          // First sandboxed resume of a flat, pre-isolation session only.
          // Never consult the flat child store again after initialization.
          const handle = await open(file, READ_FLAGS);
          try {
            const info = await handle.stat();
            if (!info.isFile() || info.nlink !== 1) throw new Error("invalid parent history");
            if (info.size <= maxBytes) {
              const buffer = Buffer.alloc(info.size);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              if (bytesRead !== info.size) throw new Error("parent changed");
              const lines = buffer.toString("utf8").split("\n");
              let header;
              try { header = JSON.parse(lines.shift()); } catch { throw new Error("invalid parent history"); }
              if (header?.type !== "session" || header.id !== id || header.cwd !== profile.cwd) throw new Error("parent changed");
              if (header.version === 3) {
                await copyTasks({ cwd: profile.cwd, sessionDir: root }, temp, profile.cwd, resumeEntries(lines), maxBytes, { legacy: true });
              }
            }
          } finally { await handle.close(); }
        }
        await rename(temp, tasks);
      } finally { await rm(temp, { recursive: true, force: true }); }
    }
  }
  return { file, tasks, id };
}

// Persist a missing-project fallback before Pi opens the session: newer Pi
// versions validate the header cwd even when the child is spawned elsewhere.
export async function rebaseHistorySession(profile, id, saved, maxBytes) {
  const source = await resolveHistorySession(profile, id, { details: true });
  if (!source || source.path !== saved.path || source.cwd !== saved.cwd) throw new Error("source history changed");
  const handle = await open(source.path, READ_FLAGS);
  const temporary = join(resolve(source.path, ".."), `.rebase-${randomUUID()}.tmp`);
  let child;
  try {
    const parsed = await readHeader(handle, id, profile.cwd, profile.allowSubdirectories);
    if (!parsed || parsed.header.cwd !== saved.cwd || parsed.header.version !== 3 || parsed.info.size > maxBytes) {
      throw new Error("unsupported source history");
    }
    const buffer = Buffer.alloc(parsed.info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (bytesRead !== parsed.info.size || after.size !== parsed.info.size || after.mtimeMs !== parsed.info.mtimeMs) throw new Error("source history changed");
    const newline = buffer.indexOf(10);
    if (newline < 0) throw new Error("invalid source history");
    child = await open(temporary, "wx", 0o600);
    await child.writeFile(Buffer.concat([
      Buffer.from(JSON.stringify({ ...parsed.header, cwd: profile.cwd })),
      buffer.subarray(newline, bytesRead),
    ]));
    await child.sync();
    const current = await lstat(source.path);
    if (current.dev !== after.dev || current.ino !== after.ino || current.size !== after.size || current.mtimeMs !== after.mtimeMs) throw new Error("source history changed");
    await rename(temporary, source.path);
  } finally {
    await handle.close();
    await child?.close();
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

export class ConversationHistoryError extends Error {
  constructor(message) { super(message); this.name = "ConversationHistoryError"; }
}

// Read-only validation of the source. All writes go to an exclusively created
// child file, published only when complete. No client-supplied paths are used.
export async function createConversationHistory(profile, sourceId, snapshot, prefix, id, maxBytes) {
  if (!NATIVE_SESSION_ID_RE.test(id) || id === sourceId) throw new Error("invalid child session ID");
  const source = await resolveHistorySession(profile, sourceId);
  if (!source) throw new ConversationHistoryError("source history could not be uniquely resolved in this profile's session directories");
  const handle = await open(source, READ_FLAGS);
  try {
    const parsed = await readHeader(handle, sourceId, profile.cwd, profile.allowSubdirectories);
    if (!parsed || parsed.header.version !== 3) throw new ConversationHistoryError("source history must use Pi session format v3 with a matching session ID and workspace");
    if (parsed.info.size > maxBytes) throw new ConversationHistoryError(`source history is ${parsed.info.size} bytes, exceeding maxRecordBytes (${maxBytes}); ask the administrator to raise this limit`);
    const buffer = Buffer.alloc(parsed.info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (bytesRead !== parsed.info.size || after.size !== parsed.info.size || after.mtimeMs !== parsed.info.mtimeMs) {
      throw new ConversationHistoryError("source history changed while being read; wait for Pi to settle and retry");
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    const entries = text.trimEnd().split("\n").map((line) => JSON.parse(line));
    if (!isDeepStrictEqual(entries.slice(1), snapshot.entries)) throw new ConversationHistoryError("persisted source history does not match Pi's in-memory entries; wait for Pi to settle and retry");
  } finally { await handle.close(); }
  const roots = await historyDirectories(profile);
  if (!roots.includes(resolve(source, ".."))) throw new ConversationHistoryError("source history directory changed; refresh and retry");
  // An orphan project's source may live in an extra session directory. Publish
  // the child in the primary directory owned by the selected profile.
  const root = await historyDirectory(profile);
  if (!root) throw new ConversationHistoryError("profile's primary session directory is unavailable");
  const timestamp = new Date().toISOString();
  const path = join(root, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  const temporary = join(root, `.conversation-${id}.tmp`);
  const header = { type: "session", version: 3, id, timestamp, cwd: profile.cwd, parentSession: source };
  const output = [header, ...prefix].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  const child = await open(temporary, "wx", 0o600);
  try {
    await child.writeFile(output);
    await child.sync();
    await link(temporary, path); // Atomic publication without overwriting any history.
  } finally {
    await child.close();
    await unlink(temporary);
  }
  return path;
}

// Sidecar markers leave native Pi JSONL files untouched. Exclusive creation
// makes repeated archive requests safe without following existing symlinks.
export async function archiveHistory(profile, id) {
  if (!NATIVE_SESSION_ID_RE.test(id)) throw new Error("invalid archive session ID");
  let root;
  const saved = await resolveHistorySession(profile, id, { details: true });
  if (saved?.path) {
    root = resolve(saved.path, "..");
  } else {
    if (!profile.sessionDir) return; // Ephemeral profiles have no browsable history.
    try { root = await historyDirectory(profile); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (!root) throw new Error("invalid history directory");
  }
  const path = join(root, `.archived-${id.toLowerCase()}`);
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
    await handle.sync();
  } catch (error) {
    if (error.code !== "EEXIST" || !(await lstat(path)).isFile()) throw error;
  } finally { await handle?.close(); }
}

// The index is never authority to read or remove a file. Resolve this exact
// native ID again, pin its parent and revalidate the opened file and header.
export async function withNativeHistory(profile, id, operation) {
  const path = await resolveHistorySession(profile, id);
  if (!path) return null;
  const root = resolve(path, "..");
  const approved = [profile.sessionDir, ...(profile.extraSessionDirs ?? [])];
  if (!approved.some(dir => dir && resolve(dir) === root) || await realpath(root) !== root) throw new Error("history directory changed");
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const base = process.platform === "linux" ? `/proc/self/fd/${directory.fd}` : root;
    const saved = join(base, basename(path));
    const handle = await open(saved, READ_FLAGS);
    try {
      const parsed = await readHeader(handle, id, profile.cwd, profile.allowSubdirectories);
      if (!parsed || parsed.info.nlink !== 1 || parsed.header.version !== 3) throw new Error("unsupported history");
      const version = historyVersion(parsed.info);
      const verify = async () => {
        if (historyVersion(await lstat(saved)) !== version || await realpath(root) !== root) throw new Error("history changed");
        const current = await lstat(root), pinned = await directory.stat();
        if (current.dev !== pinned.dev || current.ino !== pinned.ino) throw new Error("history directory changed");
      };
      return await operation({ handle, info: parsed.info, saved, root, version, verify,
        marker: join(base, `.archived-${id.toLowerCase()}`) });
    } finally { await handle.close(); }
  } finally { await directory.close(); }
}

// Only the supervisor's empty archive marker authorizes a permanent removal.
// Delete the JSONL first: a failed unlink must never make it visible again.
export async function changeStoredHistory(profile, profileName, id, action, expected) {
  if (process.platform !== "linux") throw new Error("history cleanup requires procfs");
  return withNativeHistory(profile, id, async ({ saved, root, marker, version, verify }) => {
    if (expected && expected.version !== version) throw new Error("history changed");
    if (action === "archive") {
      await verify();
      const file = await open(marker, "wx", 0o600);
      await file.close();
      return true;
    }
    if (action !== "purge") throw new Error("invalid history action");
    const archive = await lstat(marker);
    if (!archive.isFile() || archive.nlink !== 1 || archive.size !== 0
      || (expected && expected.archivedAt !== archive.mtime.toISOString())) throw new Error("archive changed");
    await verify();
    await unlink(saved);
    // Once the transcript is gone, still publish a tombstone even if a
    // sidecar disappears or becomes inaccessible during cleanup.
    for (const cleanup of [() => unlink(marker), () => removeSessionFolder(profile, profileName, id),
      () => removeFamily(root, id)]) {
      try { await cleanup(); }
      catch (error) {
        if (error.code !== "ENOENT") process.stderr.write("pi-rpc: unable to remove a purged history sidecar\n");
      }
    }
    return true;
  });
}

// Relocate a persisted conversation into another profile's sessionDir, rewriting
// the session header cwd so history discovery accepts it under the target. Folder
// labels stay optional organizational metadata on the destination profile.
export async function moveHistorySession(sourceProfile, sourceProfileName, targetProfile, targetProfileName, id, { folder = "", maxBytes } = {}) {
  if (!NATIVE_SESSION_ID_RE.test(id)) throw new Error("invalid session ID");
  if (typeof sourceProfileName !== "string" || !sourceProfileName) throw new Error("source profile name is required");
  if (typeof targetProfileName !== "string" || !targetProfileName) throw new Error("target profile name is required");
  if (sourceProfileName === targetProfileName) throw new Error("source and target profiles must differ");
  if (typeof maxBytes !== "number" || !(maxBytes > 0)) throw new Error("maxBytes is required");
  folder = normalizeSessionFolder(folder);
  if (typeof targetProfile?.sessionDir !== "string" || !targetProfile.sessionDir) {
    throw new Error("target profile has no session directory");
  }

  const existingTarget = await resolveHistorySession(targetProfile, id, { details: true });
  const saved = await resolveHistorySession(sourceProfile, id, { details: true });
  if (!saved?.path && !existingTarget?.path) throw new Error("source history is not uniquely persisted");

  await mkdir(targetProfile.sessionDir, { recursive: true, mode: 0o700 });
  const targetRoot = await historyDirectory(targetProfile);
  if (!targetRoot) throw new Error("target history directory unavailable");

  let destination = existingTarget?.path || null;
  let archived = false;

  if (!destination) {
    const sourcePath = saved.path;
    const sourceRoot = resolve(sourcePath, "..");
    const handle = await open(sourcePath, READ_FLAGS);
    let content;
    try {
      const parsed = await readHeader(handle, id, sourceProfile.cwd, sourceProfile.allowSubdirectories);
      if (!parsed || parsed.header.version !== 3) throw new Error("unsupported source history");
      if (parsed.info.size > maxBytes) throw new Error("source history exceeds size limit");
      const buffer = Buffer.alloc(parsed.info.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const after = await handle.stat();
      if (bytesRead !== parsed.info.size || after.size !== parsed.info.size || after.mtimeMs !== parsed.info.mtimeMs) {
        throw new Error("source history changed");
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
      const newline = text.indexOf("\n");
      if (newline <= 0) throw new Error("invalid source history");
      const header = JSON.parse(text.slice(0, newline));
      if (header?.type !== "session" || header.id !== id || header.version !== 3) throw new Error("invalid source history");
      header.cwd = targetProfile.cwd;
      content = Buffer.from(`${JSON.stringify(header)}${text.slice(newline)}`, "utf8");
    } finally { await handle.close(); }

    try {
      const marker = await lstat(join(sourceRoot, `.archived-${id.toLowerCase()}`));
      if (!marker.isFile()) throw new Error("invalid archive marker");
      archived = true;
    } catch (error) { if (error.code !== "ENOENT") throw error; }

    destination = join(targetRoot, basename(sourcePath));
    const oldTasks = await familyPath(sourceRoot, id).catch(error => { if (error.code !== "ENOENT") throw error; });
    const family = oldTasks && await lstat(oldTasks).catch(error => { if (error.code !== "ENOENT") throw error; });
    const temporary = join(targetRoot, `.move-${id}.tmp`);
    const child = await open(temporary, "wx", 0o600);
    try {
      await child.writeFile(content);
      await child.sync();
      let prepared = false;
      if (family) {
        if (!family.isDirectory()) throw new Error("invalid source task directory");
        const entries = content.toString("utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
        await preparePrivateHistory(targetProfile, id, destination, maxBytes, {
          source: { cwd: saved.cwd, sessionDir: oldTasks }, entries, moving: true,
        });
        prepared = true;
      }
      try { await link(temporary, destination); }
      catch (error) {
        if (prepared) await removeFamily(targetRoot, id);
        throw error;
      }
    } finally {
      await child.close();
      await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }

    if (archived) {
      const marker = join(targetRoot, `.archived-${id.toLowerCase()}`);
      let markerHandle;
      try {
        markerHandle = await open(marker, "wx", 0o600);
        await markerHandle.sync();
      } catch (error) {
        if (error.code !== "EEXIST" || !(await lstat(marker)).isFile()) throw error;
      } finally { await markerHandle?.close(); }
    }

    if (archived) {
      await unlink(join(sourceRoot, `.archived-${id.toLowerCase()}`)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    await unlink(sourcePath);
    if (family) await removeFamily(sourceRoot, id);
  } else if (saved?.path && saved.path !== destination) {
    const sourceRoot = resolve(saved.path, "..");
    try {
      const marker = await lstat(join(sourceRoot, `.archived-${id.toLowerCase()}`));
      if (marker.isFile()) {
        archived = true;
        await unlink(join(sourceRoot, `.archived-${id.toLowerCase()}`)).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    await unlink(saved.path).catch((error) => { if (error.code !== "ENOENT") throw error; });
  } else {
    try {
      const marker = await lstat(join(targetRoot, `.archived-${id.toLowerCase()}`));
      archived = marker.isFile();
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  const targetFolderRoot = await sessionFolderDirectory(targetProfile);
  await writeSessionFolder(targetFolderRoot, targetProfile, targetProfileName, id, folder);
  try {
    const sourceFolderRoot = await sessionFolderDirectory(sourceProfile);
    if (sourceFolderRoot !== targetFolderRoot) {
      await writeSessionFolder(sourceFolderRoot, sourceProfile, sourceProfileName, id, "");
    }
  } catch { /* Source folder storage may be missing after a completed move. */ }

  return { id, profile: targetProfileName, cwd: targetProfile.cwd, folder, archived };
}

// An optional private index lets sync avoid rereading the header and tail of
// every unchanged file. The filename alone is never a cache key.
export function historyVersion(info) {
  return createHash("sha256").update(JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs])).digest("base64url");
}

export async function listHistory(profile, profileName, { includeArchived = false, index } = {}) {
  if (!profile.sessionDir && !(Array.isArray(profile.extraSessionDirs) && profile.extraSessionDirs.length)) {
    return { sessions: [], truncated: false };
  }
  let roots;
  try {
    roots = await historyDirectories(profile);
  } catch (error) {
    if (error.code === "ENOENT") return { sessions: [], truncated: false };
    throw error;
  }
  if (!roots.length && index?.size) throw new Error("indexed history storage unavailable");
  if (!roots.length) return { sessions: [], truncated: false };
  const files = [];
  let visited = 0, truncated = false;
  for (const root of roots) {
    let directory;
    try { directory = await opendir(root); }
    catch (error) {
      if (error.code === "ENOENT" && !index) continue;
      throw error;
    }
    for await (const entry of directory) {
      if (entry.name === ".session-folders" && entry.isDirectory()) continue;
      if (++visited > MAX_ENTRIES) { truncated = true; break; }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const id = entry.name.slice(-42, -6);
      if (!NATIVE_SESSION_ID_RE.test(id)) continue;
      const path = join(root, entry.name);
      try {
        let marker;
        try { marker = await lstat(join(root, `.archived-${id.toLowerCase()}`)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        if (marker && !includeArchived) continue;
        const info = await lstat(path);
        if (info.isFile()) files.push({ path, id, archived: Boolean(marker), modified: info.mtimeMs,
          ...(index && { version: historyVersion(info), archivedAt: marker?.mtime.toISOString() ?? null }) });
      } catch (error) {
        // A partial scan cannot establish deletions for a sync client.
        if (index) throw error;
      }
    }
    if (truncated) break;
  }
  files.sort((a, b) => b.modified - a.modified);
  if (files.length > 1000) truncated = true;
  const sessions = [], seen = new Set(), duplicates = new Set();
  for (const file of files.slice(0, 1000)) {
    let handle;
    try {
      const cached = index?.get(file.id);
      if (cached && cached.version === file.version) {
        if (seen.has(file.id)) { duplicates.add(file.id); continue; }
        seen.add(file.id);
        sessions.push({ ...cached, archived: file.archived, archivedAt: file.archivedAt });
        continue;
      }
      // Never follow a session-file symlink, or block on a replaced FIFO.
      handle = await open(file.path, READ_FLAGS);
      const parsed = await readHeader(handle, file.id, profile.cwd, profile.allowSubdirectories);
      if (!parsed) {
        if (cached) throw new Error("indexed history unavailable");
        continue;
      }
      const { info, header, lines } = parsed;
      if (seen.has(header.id)) { duplicates.add(header.id); continue; }
      seen.add(header.id);
      if (info.size > WINDOW_BYTES) {
        const last = Buffer.alloc(WINDOW_BYTES);
        const result = await handle.read(last, 0, last.length, info.size - last.length);
        // Discard the first partial record; an incomplete final append is ignored below.
        lines.push(...last.subarray(0, result.bytesRead).toString("utf8").split("\n").slice(1));
      }
      let name, firstMessage;
      for (const line of lines) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.type === "session_info") name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!firstMessage && entry?.type === "message" && entry.message?.role === "user") {
          firstMessage = messageTitle([entry.message]);
        }
      }
      const created = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
      sessions.push({
        id: header.id, name: (name || firstMessage || "Untitled session").slice(0, 200),
        cwd: header.cwd, profile: profileName,
        createdAt: Number.isFinite(created) ? new Date(created).toISOString() : info.mtime.toISOString(),
        modifiedAt: info.mtime.toISOString(),
        archived: file.archived,
        ...(index && { version: historyVersion(info), archivedAt: file.archivedAt }),
      });
    } catch (error) {
      if (index?.has(file.id)) throw error;
      // Discovery is best effort for previously unknown, malformed histories.
    }
    finally { await handle?.close(); }
  }
  if (index && duplicates.size) throw new Error("ambiguous history");
  return { sessions: sessions.filter((session) => !duplicates.has(session.id)), truncated };
}

// Folder names are labels, never filesystem paths. Keep normalization identical
// to web/sidebar.mjs (including empty slash components and JS string lengths).
export function normalizeSessionFolder(value) {
  if (typeof value !== "string") throw new Error("folder must be a string");
  const parts = value.trim().split("/").map((part) => part.trim()).filter(Boolean);
  if (parts.length > 12 || parts.some((part) => part === "." || part === ".." || part.length > 80)) {
    throw new Error("Use up to 12 folder levels, with names of at most 80 characters (not . or ..).");
  }
  return parts.join("/");
}

export async function sessionFolderDirectory(profile) {
  try {
    const root = await historyDirectory(profile);
    if (root) return root;
  } catch { /* Surface unavailable storage consistently, including permissions. */ }
  throw new Error("session folders require an accessible profile sessionDir directory");
}

function folderPrefix(profile, profileName) {
  // Profiles sharing storage must not share assignments. No supplied path or
  // profile name is interpolated into a filename.
  const scope = createHash("sha256").update(JSON.stringify([profileName, profile.cwd])).digest("hex");
  return `.session-folder-${scope}-`;
}

// Pin both directory lookups with no-follow handles. The Linux runtime uses
// procfs descriptor paths as openat-style anchors: replacing the subdirectory
// with a symlink after validation cannot redirect reads, writes or cleanup.
async function openFolderStorage(root, create) {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const parent = await open(root, flags);
  try {
    const path = `/proc/self/fd/${parent.fd}/.session-folders`;
    if (create) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    let directory;
    try { directory = await open(path, flags); }
    catch (error) { if (!create && error.code === "ENOENT") return null; throw error; }
    try {
      if (create) await parent.sync();
      return directory;
    } catch (error) { await directory.close(); throw error; }
  } finally { await parent.close(); }
}

async function readSessionFolder(path, id) {
  const handle = await open(path, READ_FLAGS);
  try {
    const info = await handle.stat();
    // Worst-case JSON escaping of 12 * 80 UTF-16 units fits in 8 KiB.
    if (!info.isFile() || info.size > 8192) throw new Error("invalid folder sidecar");
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw new Error("folder sidecar changed");
    const value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    if (value?.id !== id || normalizeSessionFolder(value.folder) !== value.folder) {
      throw new Error("invalid folder sidecar");
    }
    return value.folder;
  } finally { await handle.close(); }
}

export async function writeSessionFolder(root, profile, profileName, id, folder, { importOnly = false } = {}) {
  if (typeof id !== "string" || !NATIVE_SESSION_ID_RE.test(id)) throw new Error("invalid session ID");
  if (typeof importOnly !== "boolean") throw new Error("importOnly must be a boolean");
  folder = normalizeSessionFolder(folder);
  const directory = await openFolderStorage(root, true);
  try {
    const base = `/proc/self/fd/${directory.fd}`;
    const path = join(base, `${folderPrefix(profile, profileName)}${id}.json`);
    const temporary = join(base, `.session-folder-tmp-${randomUUID()}`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      // Empty folders are persistent tombstones, not absent metadata.
      await handle.writeFile(JSON.stringify({ id, folder }));
      await handle.sync();
      if (importOnly) {
        // Atomic create-if-absent across processes, including concurrent updates.
        try { await link(temporary, path); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
      } else {
        // Atomic per-session replacement, without following destination symlinks.
        await rename(temporary, path);
      }
    } finally {
      await handle.close();
      await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
    await directory.sync();
    // A losing import must report stored metadata, never the proposed label.
    return importOnly ? await readSessionFolder(path, id) : folder;
  } finally { await directory.close(); }
}

async function removeSessionFolder(profile, profileName, id) {
  if (!NATIVE_SESSION_ID_RE.test(id)) throw new Error("invalid session ID");
  const root = await historyDirectory(profile);
  if (!root) return;
  const storage = await openFolderStorage(root, false);
  if (!storage) return;
  try {
    await unlink(`/proc/self/fd/${storage.fd}/${folderPrefix(profile, profileName)}${id}.json`)
      .catch(error => { if (error.code !== "ENOENT") throw error; });
  } finally { await storage.close(); }
}

export async function listSessionFolders(root, profile, profileName) {
  const storage = await openFolderStorage(root, false);
  if (!storage) return [];
  try {
    const prefix = folderPrefix(profile, profileName);
    const folders = [], native = new Set(), duplicates = new Set();
    const directory = await opendir(root);
    let visited = 0;
    for await (const entry of directory) {
      if (entry.name === ".session-folders" && entry.isDirectory()) continue;
      if (++visited > MAX_ENTRIES) throw new Error("native session directory exceeds 10000 entries");
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const id = entry.name.slice(-42, -6);
      if (!NATIVE_SESSION_ID_RE.test(id)) continue;
      let handle;
      try {
        handle = await open(join(root, entry.name), READ_FLAGS);
        if (await readHeader(handle, id, profile.cwd, profile.allowSubdirectories)) {
          if (native.has(id)) duplicates.add(id);
          native.add(id);
        }
      } catch { /* Same best-effort native discovery as history listing. */ }
      finally { await handle?.close(); }
    }
    // Bounded exact lookups rather than a metadata directory scan. At most
    // MAX_ENTRIES sidecars are read, regardless of stale files, other scopes or
    // concurrent temporary writes. Metadata accumulation cannot brick GET.
    for (const id of native) {
      if (duplicates.has(id)) continue;
      try {
        const folder = await readSessionFolder(`/proc/self/fd/${storage.fd}/${prefix}${id}.json`, id);
        folders.push({ id, folder });
      } catch { /* Ignore corrupt, symlinked, non-regular or removed sidecars. */ }
    }
    return folders.sort((a, b) => a.id.localeCompare(b.id));
  } finally { await storage.close(); }
}

export function sessionFolderMatches(path, folder) {
  return folder === path || folder.startsWith(`${path}/`);
}

// Ungroup every persisted assignment under folder (exact or nested). Empty
// tombstones prevent older browsers from resurrecting removed labels.
export async function deleteSessionFolder(root, profile, profileName, folder) {
  folder = normalizeSessionFolder(folder);
  if (!folder) throw new Error("folder must not be empty");
  const matches = (await listSessionFolders(root, profile, profileName))
    .filter((item) => item.folder && sessionFolderMatches(folder, item.folder));
  const ungrouped = [];
  for (const item of matches) {
    await writeSessionFolder(root, profile, profileName, item.id, "");
    ungrouped.push({ id: item.id, folder: "" });
  }
  return { folder, ungrouped };
}
