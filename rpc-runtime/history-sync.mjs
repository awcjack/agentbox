import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { listHistory } from "./history.mjs";

const require = createRequire(import.meta.url);
const DAY = 86_400_000;

function scopeFor(profile, name) {
  return createHash("sha256").update(JSON.stringify([name, profile.cwd, profile.sessionDir,
    profile.allowSubdirectories, profile.extraSessionDirs])).digest("hex");
}

// Never create a database in a project or its sandbox-writable sessionDir.
// Only metadata lives here; Pi's JSONL remains authoritative for all messages.
function openIndex(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = lstatSync(root);
  if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid()) throw new Error("unsafe index directory");
  const path = join(root, "history.sqlite");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("unsafe history index");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS catalog (
      revision INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, id TEXT NOT NULL,
      summary TEXT, UNIQUE(scope,id));
    CREATE TABLE IF NOT EXISTS generations (scope TEXT PRIMARY KEY, epoch TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, opened INTEGER, pinned INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS resources (id TEXT PRIMARY KEY, preset TEXT);
    CREATE TABLE IF NOT EXISTS live (id TEXT PRIMARY KEY, profile TEXT NOT NULL, scope TEXT NOT NULL, processId TEXT NOT NULL);`);
  return db;
}

export function createHistorySync(root, now) {
  let connection;
  const database = () => connection ??= openIndex(root);
  const scans = new Map();
  // Activity follows the native UUID across project moves and runtime restarts.
  let activityReader;
  function activity(id) {
    activityReader ??= database().prepare("SELECT opened, pinned FROM activity WHERE id = ?");
    const row = activityReader.get(id.toLowerCase());
    return { lastOpenedAt: row?.opened == null ? null : new Date(row.opened).toISOString(), pinned: Boolean(row?.pinned) };
  }
  function mark(id, pinned) {
    if (pinned === undefined) {
      database().prepare(`INSERT INTO activity(id,opened) VALUES (?,?)
        ON CONFLICT(id) DO UPDATE SET opened=excluded.opened`).run(id.toLowerCase(), now());
    } else {
      database().prepare(`INSERT INTO activity(id,pinned) VALUES (?,?)
        ON CONFLICT(id) DO UPDATE SET pinned=excluded.pinned`).run(id.toLowerCase(), Number(pinned));
    }
    return activity(id);
  }

  function transaction(write) {
    const db = database();
    db.exec("BEGIN IMMEDIATE");
    try { write(db); db.exec("COMMIT"); }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Checkpoint the bounded live set, not the history catalog or message data.
  // Never take launch paths, commands or environment from the checkpoint.
  function liveSessions(profiles) {
    return database().prepare("SELECT id, profile, scope, processId FROM live ORDER BY rowid LIMIT 1000").all()
      .filter(row => profiles.has(row.profile) && row.scope === scopeFor(profiles.get(row.profile), row.profile));
  }
  function saveLiveSessions(profiles, rows) {
    transaction(db => {
      db.exec("DELETE FROM live");
      const insert = db.prepare("INSERT INTO live(id,profile,scope,processId) VALUES (?,?,?,?)");
      for (const { id, profile, processId } of rows) {
        insert.run(id, profile, scopeFor(profiles.get(profile), profile), processId);
      }
    });
  }

  // A stored NULL is an explicit Shared choice, distinct from no choice yet.
  function resourcePreset(id) {
    return database().prepare("SELECT preset FROM resources WHERE id=?").get(id.toLowerCase())?.preset;
  }
  function saveResourcePreset(id, preset) {
    database().prepare("INSERT OR REPLACE INTO resources(id,preset) VALUES (?,?)").run(id.toLowerCase(), preset);
  }

  function forget(profile, name, id) {
    const scope = scopeFor(profile, name);
    for (const scan of scans.values()) scan.removed.add(id);
    transaction(db => {
      db.prepare("DELETE FROM activity WHERE id=?").run(id.toLowerCase());
      db.prepare("DELETE FROM resources WHERE id=?").run(id.toLowerCase());
      // Also clear stale title caches from previous profile/discovery scopes.
      const put = db.prepare("INSERT OR REPLACE INTO catalog(scope,id,summary) VALUES (?,?,NULL)");
      const scopes = db.prepare("SELECT scope FROM catalog WHERE id=? AND summary IS NOT NULL").all(id);
      for (const key of new Set([scope, ...scopes.map(row => row.scope)])) put.run(key, id);
    });
  }

  async function reconcile(profile, name, scope, removed) {
    const db = database();
    const previous = new Map(db.prepare("SELECT id, summary FROM catalog WHERE scope=? AND summary IS NOT NULL")
      .all(scope).map(({ id, summary }) => [id, JSON.parse(summary)]));
    const result = await listHistory(profile, name, { includeArchived: true, index: previous });
    if (result.truncated) throw new Error("incomplete history scan");
    const rows = [], changes = [];
    for (const session of result.sessions) {
      if (removed.has(session.id)) continue;
      Object.assign(session, activity(session.id));
      const summary = JSON.stringify(session);
      if (summary !== JSON.stringify(previous.get(session.id))) changes.push([session.id, summary]);
      previous.delete(session.id);
      rows.push(session);
    }
    for (const id of previous.keys()) if (!removed.has(id)) changes.push([id, null]);
    if (changes.length || !db.prepare("SELECT 1 FROM generations WHERE scope=?").get(scope)) {
      transaction(db => {
        db.prepare("INSERT OR IGNORE INTO generations VALUES (?,?)").run(scope, randomUUID());
        const put = db.prepare("INSERT OR REPLACE INTO catalog(scope,id,summary) VALUES (?,?,?)");
        for (const [id, summary] of changes) put.run(scope, id, summary);
        // A generation reset is safer than silently losing a deletion cursor.
        if (db.prepare("SELECT count(*) AS n FROM catalog WHERE scope=? AND summary IS NULL").get(scope).n > 2000) {
          db.prepare("DELETE FROM catalog WHERE scope=? AND summary IS NULL").run(scope);
          db.prepare("UPDATE generations SET epoch=? WHERE scope=?").run(randomUUID(), scope);
        }
      });
    }
    return rows;
  }

  function scan(profile, name) {
    const scope = scopeFor(profile, name);
    if (!scans.has(scope)) {
      const removed = new Set();
      const promise = reconcile(profile, name, scope, removed).finally(() => scans.delete(scope));
      scans.set(scope, { promise, removed });
    }
    return scans.get(scope).promise;
  }

  async function sync(profile, name, cursor) {
    await scan(profile, name);
    const scope = scopeFor(profile, name), db = database();
    const { epoch } = db.prepare("SELECT epoch FROM generations WHERE scope=?").get(scope);
    const { latest } = db.prepare("SELECT coalesce(max(revision),0) AS latest FROM catalog WHERE scope=?").get(scope);
    const match = /^([a-f0-9-]{36})\.(\d{1,16})$/.exec(cursor);
    const reset = !match || match[1] !== epoch || Number(match[2]) > latest;
    const sessions = [], deleted = [];
    for (const { id, summary } of db.prepare("SELECT id,summary FROM catalog WHERE scope=? AND revision>? ORDER BY revision")
      .iterate(scope, reset ? 0 : Number(match[2]))) {
      if (summary !== null) sessions.push(JSON.parse(summary));
      else if (!reset) deleted.push(id);
    }
    return { profile: name, cursor: `${epoch}.${latest}`, reset, sessions, deleted };
  }

  return { activity, mark, forget, sync, scan, resourcePreset, saveResourcePreset, liveSessions, saveLiveSessions, close: () => connection?.close() };
}

export function retentionAction(session, policy, now) {
  if (!policy.enable || session.pinned) return null;
  const days = session.archived ? policy.deleteArchivedAfterDays : policy.archiveAfterDays;
  const last = Math.max(Date.parse(session.modifiedAt), session.lastOpenedAt ? Date.parse(session.lastOpenedAt) : 0,
    session.archived ? Date.parse(session.archivedAt) : 0);
  if (!days || !Number.isFinite(last) || last > now - days * DAY) return null;
  return session.archived ? "purge" : "archive";
}
