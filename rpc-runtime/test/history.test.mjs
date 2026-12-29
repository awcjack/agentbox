import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { preparePrivateHistory, changeStoredHistory, listSessionFolders, writeSessionFolder, deleteSessionFolder, sessionFolderMatches, normalizeSessionFolder, sessionFolderDirectory, archiveHistory, createConversationHistory, listHistory, moveHistorySession, NATIVE_SESSION_ID_RE, resolveHistorySession } from "../history.mjs";

const ID = "01991817-3dac-7000-8123-0123456789ab";
const OLD_ID = "3d90a428-2ed7-4a53-8aef-b5f5489f0e63";
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, profile: { sessionDir: root, cwd: "/workspace" } };
}
function header(id = ID, cwd = "/workspace") { return JSON.stringify({ type: "session", version: 3, id, cwd }); }

test("private histories migrate only authorized tasks, never rescan flat storage, and fork independent copies", async t => {
  const { root, profile } = await fixture(t);
  const taskId = `pi-workflow-${ID}`, unrelated = `pi-workflow-${OLD_ID}`;
  const record = { type: "message", id: "m", parentId: null, message: { role: "toolResult", toolName: "task", details: { results: [{ taskId }] } } };
  const file = join(root, `parent_${ID}.jsonl`);
  await writeFile(file, `${header()}\n${JSON.stringify(record)}\n`);
  for (const id of [taskId, unrelated]) await writeFile(join(root, `legacy_${id}.jsonl`), `${header(id)}\n`);
  const owner = await preparePrivateHistory(profile, ID, file, 4096);
  const childName = `child_${taskId}.jsonl`;
  assert.deepEqual(await readdir(owner.tasks), [childName]);
  await writeFile(file, `${header()}\n${JSON.stringify(record).replace(taskId, unrelated)}\n`);
  assert.deepEqual(await preparePrivateHistory(profile, ID, file, 4096), owner);
  assert.deepEqual(await readdir(owner.tasks), [childName]);
  const forkPath = join(root, `fork_${OLD_ID}.jsonl`);
  await writeFile(forkPath, `${header(OLD_ID)}\n${JSON.stringify(record)}\n`);
  const fork = await preparePrivateHistory(profile, OLD_ID, forkPath, 4096, {
    source: { cwd: profile.cwd, sessionDir: owner.tasks }, entries: [record],
  });
  assert.notEqual(fork.tasks, owner.tasks);
  assert.deepEqual(await readdir(fork.tasks), [childName]);
  await writeFile(join(owner.tasks, childName), "changed");
  assert.equal(await readFile(join(fork.tasks, childName), "utf8"), `${header(taskId)}\n`);
  const dest = { cwd: "/project", sessionDir: join(root, "destination") };
  await moveHistorySession(profile, "default", dest, "project", OLD_ID, { maxBytes: 4096 });
  const moved = await preparePrivateHistory(dest, OLD_ID, await resolveHistorySession(dest, OLD_ID), 4096);
  assert.equal(JSON.parse(await readFile(join(moved.tasks, childName), "utf8")).cwd, dest.cwd);
  await assert.rejects(stat(fork.tasks), { code: "ENOENT" });
  if (process.platform === "linux") {
    await archiveHistory(dest, OLD_ID);
    await changeStoredHistory(dest, "project", OLD_ID, "purge");
    await assert.rejects(stat(moved.tasks), { code: "ENOENT" });
    assert.deepEqual(await readdir(owner.tasks), [childName]);
  }
});

test("legacy resume copies only tasks from an intact Pi branch, never from damaged records", async t => {
  const { root, profile } = await fixture(t);
  const taskId = `pi-workflow-${ID}`;
  await writeFile(join(root, `legacy_${taskId}.jsonl`), `${header(taskId)}\n`);
  const task = parentId => JSON.stringify({ type: "message", id: "m", parentId,
    message: { role: "toolResult", toolName: "task", details: { results: [{ taskId }] } } });
  const resume = async (id, body) => {
    const file = join(root, `parent_${id}.jsonl`);
    await writeFile(file, `${header(id)}\n${body}\n`);
    const { tasks } = await preparePrivateHistory(profile, id, file, 4096);
    return readdir(tasks);
  };
  assert.deepEqual(await resume(ID, `\0\0\n${task(null)}\n{`), [`child_${taskId}.jsonl`]);
  assert.deepEqual(await resume(OLD_ID, `\0${task(null)}\n${task("missing")}`), []);
});

test("private histories reject symlinked task roots and reused fresh IDs", async t => {
  const { root, profile } = await fixture(t);
  const session = await preparePrivateHistory(profile, ID, undefined, 4096);
  await assert.rejects(preparePrivateHistory(profile, ID, undefined, 4096));
  await rm(session.tasks, { recursive: true });
  await symlink(root, session.tasks);
  await assert.rejects(preparePrivateHistory(profile, ID, session.file, 4096));
  await rm(join(root, ".families"), { recursive: true });
  await symlink(root, join(root, ".families"));
  await assert.rejects(preparePrivateHistory(profile, ID, session.file, 4096));
});

test("archives persist without modifying history and reject unsafe markers", async (t) => {
  const { root, profile } = await fixture(t);
  const source = join(root, `${ID}.jsonl`), original = `${header()}\n`;
  await writeFile(source, original);
  assert.equal((await listHistory(profile, "default")).sessions[0].archived, false);
  await writeFile(join(root, `${OLD_ID}.jsonl`), `${header(OLD_ID)}\n`);
  await archiveHistory(profile, ID);
  await archiveHistory(profile, ID); // Idempotent.
  assert.deepEqual((await listHistory({ ...profile }, "default")).sessions.map((session) => session.id), [OLD_ID]);
  const all = (await listHistory(profile, "default", { includeArchived: true })).sessions;
  assert.equal(all.length, 2);
  assert.equal(all.find((session) => session.id === ID).archived, true);
  assert.equal(all.find((session) => session.id === OLD_ID).archived, false);
  assert.equal(await resolveHistorySession(profile, ID), source);
  assert.equal(await readFile(source, "utf8"), original);
  const marker = join(root, `.archived-${ID}`);
  assert.equal((await stat(marker)).mode & 0o777, 0o600);
  await rm(marker);
  await symlink(source, marker);
  await assert.rejects(archiveHistory(profile, ID));
  assert.equal(await readFile(source, "utf8"), original);
  await assert.rejects(archiveHistory(profile, "../../escape"));
  await archiveHistory({ cwd: "/workspace" }, ID);
});

test("history exposes header creation time independently of modification, rename and archive time", async (t) => {
  const { root, profile } = await fixture(t);
  const source = join(root, `${ID}.jsonl`);
  const original = `${JSON.stringify({ ...JSON.parse(header()), timestamp: "2026-01-02T11:00:00+01:00" })}\n`;
  await writeFile(source, original);
  await utimes(source, new Date("2026-02-03T00:00:00Z"), new Date("2026-02-03T00:00:00Z"));
  const before = (await listHistory(profile, "default")).sessions[0];
  assert.equal(before.createdAt, "2026-01-02T10:00:00.000Z");
  assert.equal(before.modifiedAt, "2026-02-03T00:00:00.000Z");

  await writeFile(source, `${original}${JSON.stringify({ type: "session_info", name: "Renamed session" })}\n`);
  await utimes(source, new Date("2026-03-04T00:00:00Z"), new Date("2026-03-04T00:00:00Z"));
  await archiveHistory(profile, ID);
  const after = (await listHistory(profile, "default", { includeArchived: true })).sessions[0];
  assert.equal(after.createdAt, before.createdAt);
  assert.equal(after.modifiedAt, "2026-03-04T00:00:00.000Z");
  assert.equal(after.name, "Renamed session");
  assert.equal(after.archived, true);
});

test("history falls back to modification time for missing or invalid creation timestamps", async (t) => {
  const { root, profile } = await fixture(t);
  const source = join(root, `${ID}.jsonl`);
  for (const timestamp of [undefined, null, "", "invalid", 123, {}]) {
    await writeFile(source, `${JSON.stringify({ ...JSON.parse(header()), timestamp })}\n`);
    const { sessions } = await listHistory(profile, "default");
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].createdAt, (await stat(source)).mtime.toISOString());
    assert.equal(sessions[0].createdAt, sessions[0].modifiedAt);
  }
});

test("conversation history publishes a private v3 child including compaction and metadata, never rewrites source", async (t) => {
  const { root, profile } = await fixture(t);
  const entries = [
    { type: "model_change", id: "m", parentId: null, provider: "test", modelId: "test" },
    { type: "message", id: "u", parentId: "m", message: { role: "user", content: "hello" } },
    { type: "custom", id: "state", parentId: "u", customType: "workflow", data: { todos: [] } },
    { type: "compaction", id: "c", parentId: "state", summary: "summary", firstKeptEntryId: "u", tokensBefore: 10 },
    { type: "message", id: "target", parentId: "c", message: { role: "user", content: "edit me" } },
  ];
  const source = join(root, `${ID}.jsonl`), snapshot = { entries, leafId: "target" };
  const original = [header(), ...entries.map((e) => JSON.stringify(e))].join("\n") + "\n";
  await writeFile(source, original);
  const path = await createConversationHistory(profile, ID, snapshot, entries.slice(0, -1), OLD_ID, 4096);
  const child = (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(child.slice(1), entries.slice(0, -1));
  assert.equal(child[0].id, OLD_ID);
  assert.equal(child[0].version, 3);
  assert.equal(child[0].parentSession, await realpath(source));
  assert.equal(child[0].cwd, profile.cwd);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await readFile(source, "utf8"), original);
  assert.equal((await readdir(root)).some((file) => file.endsWith(".tmp")), false);
  assert.equal(await resolveHistorySession(profile, OLD_ID), path);
});

test("conversation history accepts approved subdirectory and orphan-project sources", async (t) => {
  for (const orphan of [false, true]) {
    const { root, profile } = await fixture(t);
    profile.allowSubdirectories = true;
    const sourceRoot = orphan ? join(root, "orphan") : root;
    if (orphan) {
      await mkdir(sourceRoot);
      profile.extraSessionDirs = [sourceRoot];
    }
    const entries = [{ type: "message", id: "u", parentId: null, message: { role: "user", content: "hello" } }];
    const source = join(sourceRoot, `${ID}.jsonl`);
    const original = `${header(ID, "/workspace/project")}\n${JSON.stringify(entries[0])}\n`;
    await writeFile(source, original);
    const path = await createConversationHistory(profile, ID, { entries, leafId: "u" }, entries, OLD_ID, 4096);
    assert.equal(join(path, ".."), root);
    assert.equal(await resolveHistorySession(profile, OLD_ID), path);
    assert.equal(JSON.parse((await readFile(path, "utf8")).split("\n")[0]).cwd, profile.cwd);
    assert.equal(await readFile(source, "utf8"), original);
  }
});

test("conversation history fails closed on unpersisted, oversized, old-version, ambiguous and symlink sources", async (t) => {
  const { root, profile } = await fixture(t);
  const source = join(root, `${ID}.jsonl`);
  const entries = [{ type: "message", id: "u", parentId: null, message: { role: "user", content: "hello" } }];
  const snapshot = { entries, leafId: "u" };
  const valid = `${header()}\n${JSON.stringify(entries[0])}\n`;
  for (const text of [header(), valid + '{"incomplete":', valid.replace('"version":3', '"version":2'), valid.replace("hello", "other")]) {
    await writeFile(source, text);
    await assert.rejects(createConversationHistory(profile, ID, snapshot, [], OLD_ID, 4096));
    assert.equal(await readFile(source, "utf8"), text);
  }
  await writeFile(source, valid);
  await assert.rejects(createConversationHistory(profile, ID, snapshot, [], OLD_ID, 10), /exceeding maxRecordBytes \(10\)/);
  const duplicate = join(root, `duplicate_${ID}.jsonl`);
  await writeFile(duplicate, valid);
  await assert.rejects(createConversationHistory(profile, ID, snapshot, [], OLD_ID, 4096));
  await rm(source);
  await symlink(duplicate, source);
  // The only validated source is the direct regular duplicate; removing it
  // leaves an untrusted symlink, not a usable history source.
  await rm(duplicate);
  await assert.rejects(createConversationHistory(profile, ID, snapshot, [], OLD_ID, 4096));
  assert.equal(await resolveHistorySession(profile, OLD_ID), null);
});

test("history reads Pi UUIDv7 and legacy UUIDv4 sessions and bounded metadata", async (t) => {
  const { root, profile } = await fixture(t);
  const file = join(root, `2026-09-09_${ID}.jsonl`);
  await writeFile(file, `${header()}\n${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "Review my changes" }] } })}\n`);
  let result = await listHistory(profile, "personal");
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].name, "Review my changes");
  assert.equal(result.sessions[0].profile, "personal");
  assert.equal(result.sessions[0].id, ID);
  assert.equal("path" in result.sessions[0], false);
  // A huge tool/image record must not consume unbounded memory or hide the latest title.
  await writeFile(file, `${header()}\n${JSON.stringify({ type: "session_info", name: "Old title" })}\n${"x".repeat(200_000)}\n${JSON.stringify({ type: "session_info", name: "New title" })}\n{"incomplete":`);
  await writeFile(join(root, `${OLD_ID}.jsonl`), `${header(OLD_ID)}\n`);
  result = await listHistory(profile, "personal");
  assert.equal(result.sessions.length, 2);
  assert.equal(result.sessions.find((session) => session.id === ID).name, "New title");
  assert.equal(result.truncated, false);
  assert.equal(NATIVE_SESSION_ID_RE.test("../../secret"), false);
});

test("history ignores symlinks, subdirectories, other projects and invalid or mismatched headers", async (t) => {
  const { root, profile } = await fixture(t);
  const subdir = join(root, "nested");
  await mkdir(subdir);
  await writeFile(join(subdir, `${ID}.jsonl`), `${header()}\n`);
  await symlink(join(subdir, `${ID}.jsonl`), join(root, `${ID}.jsonl`));
  await writeFile(join(root, `wrong-id_${OLD_ID}.jsonl`), `${header()}\n`);
  await writeFile(join(root, `wrong-cwd_${ID}.jsonl`), `${header(ID, "/elsewhere")}\n`);
  await writeFile(join(root, `broken_${ID}.jsonl`), "not json\n");
  await writeFile(join(root, "arbitrary-name.jsonl"), `${header()}\n`);
  assert.deepEqual(await listHistory(profile, "default"), { sessions: [], truncated: false });
  assert.deepEqual(await listHistory({ cwd: "/workspace" }, "default"), { sessions: [], truncated: false });
  assert.deepEqual(await listHistory({ ...profile, sessionDir: join(root, "missing") }, "default"), { sessions: [], truncated: false });
  await symlink(subdir, join(root, "linked"));
  assert.deepEqual(await listHistory({ ...profile, sessionDir: join(root, "linked") }, "default"), { sessions: [], truncated: false });
});

test("history omits ambiguous duplicate session IDs", async (t) => {
  const { root, profile } = await fixture(t);
  await writeFile(join(root, `first_${ID}.jsonl`), `${header()}\n`);
  await writeFile(join(root, `second_${ID}.jsonl`), `${header()}\n`);
  assert.deepEqual((await listHistory(profile, "default")).sessions, []);
  assert.equal(await resolveHistorySession(profile, ID), null);
});

test("resume resolves exact UUIDv4/v7 IDs to canonical paths, never prefixes or client paths", async (t) => {
  const { root, profile } = await fixture(t);
  for (const id of [ID, OLD_ID]) {
    const file = join(root, `2026-09-09_${id}.jsonl`);
    await writeFile(file, `${header(id)}\n`);
    assert.equal(await resolveHistorySession(profile, id), await realpath(file));
    assert.equal(await resolveHistorySession({ ...profile, sessionDir: relative(process.cwd(), root) }, id), await realpath(file));
  }
  for (const id of [undefined, null, 123, {}, [], "", ID.slice(0, 8), `${ID}extra`, `${ID}\n`,
    "../../secret", join(root, `2026-09-09_${ID}.jsonl`), `2026-09-09_${ID}.jsonl`,
    ID.replace("-7000-", "-1000-"), ID.replace("-8123-", "-7123-"),
    "01991817-3dac-7000-8123-0123456789ac"]) {
    assert.equal(await resolveHistorySession(profile, id), null);
  }
  // Neither a longer filename ID nor a different header ID is an exact match.
  await rm(join(root, `2026-09-09_${ID}.jsonl`));
  await writeFile(join(root, `${ID}extra.jsonl`), `${header()}\n`);
  await writeFile(join(root, `${OLD_ID}.jsonl`), `${header()}\n`);
  assert.equal(await resolveHistorySession(profile, ID), null);
});

test("resume restores metadata across malformed body lines but still requires an intact first header", async t => {
  const { root, profile } = await fixture(t);
  const file = join(root, `${ID}.jsonl`);
  const model = { type: "model_change", id: "m", parentId: null, provider: "test", modelId: "selected" };
  await writeFile(file, `${header()}\n\0\n${JSON.stringify(model)}\n{`);
  const saved = await resolveHistorySession(profile, ID, { details: true, selection: true });
  assert.deepEqual(saved.selection.model, { provider: "test", id: "selected" });
  await writeFile(file, `\0\n${header()}\n`);
  assert.equal(await resolveHistorySession(profile, ID), null);
  await assert.rejects(preparePrivateHistory(profile, ID, file, 4096), /invalid parent history/);
  await assert.rejects(stat(join(root, ".families", ID)), { code: "ENOENT" });
});

test("resume ignores malformed, oversized, mismatched and other-cwd first headers", async (t) => {
  const { root, profile } = await fixture(t);
  const file = join(root, `${ID}.jsonl`);
  const oversized = JSON.stringify({ type: "session", id: ID, cwd: profile.cwd, padding: "x".repeat(64 * 1024) });
  for (const text of ["", "not json\n", "null\n", "[]\n", `\n${header()}\n`,
    `{"type":"message","id":"${ID}","cwd":"/workspace"}\n`,
    `${header(OLD_ID)}\n`, `${header(ID.toUpperCase())}\n`,
    `${header(ID, "/elsewhere")}\n`, `${header(ID, "/workspace/")}\n`,
    `${header(ID, "/workspace/project")}\n`, `${oversized}\n`]) {
    await writeFile(file, text);
    assert.equal(await resolveHistorySession(profile, ID), null);
    assert.deepEqual(await listHistory(profile, "default"), { sessions: [], truncated: false });
  }
  // Header-only files and headers ending at the read boundary are valid.
  for (const text of [header(), `${header().padEnd(64 * 1024 - 1)}\n${"x".repeat(200_000)}`]) {
    await writeFile(file, text);
    assert.equal(await resolveHistorySession(profile, ID), await realpath(file));
  }
});

test("resume rejects symlinks, non-regular files, nested sessions and invalid directories", async (t) => {
  const { root, profile } = await fixture(t);
  const nested = join(root, "nested");
  await mkdir(nested);
  const file = join(nested, `${ID}.jsonl`);
  await writeFile(file, `${header()}\n`);
  const link = join(root, `${ID}.jsonl`);
  await symlink(file, link);
  await symlink(nested, join(root, "linked"));
  assert.equal(await resolveHistorySession(profile, ID), null);
  for (const sessionDir of [undefined, null, "", 42, "\0", join(root, "missing"), file,
    join(root, "linked"), `${join(root, "linked")}/`]) {
    assert.equal(await resolveHistorySession({ ...profile, sessionDir }, ID), null);
  }
  await rm(link);
  await mkdir(link);
  assert.equal(await resolveHistorySession(profile, ID), null);
  await rm(link, { recursive: true });
  execFileSync("mkfifo", [link]);
  assert.equal(await resolveHistorySession(profile, ID), null);
  assert.deepEqual(await listHistory(profile, "default"), { sessions: [], truncated: false });
  // A symlink in an ancestor is canonicalized, not returned to the caller.
  await symlink(root, join(root, "ancestor"));
  assert.equal(await resolveHistorySession({ ...profile, sessionDir: join(root, "ancestor", "nested") }, ID), await realpath(file));
});

test("resume counts only validated duplicates", async (t) => {
  const { root, profile } = await fixture(t);
  const file = join(root, `${ID}.jsonl`);
  await writeFile(file, `${header()}\n`);
  await writeFile(join(root, `wrong-cwd_${ID}.jsonl`), `${header(ID, "/elsewhere")}\n`);
  await writeFile(join(root, `wrong-id_${ID}.jsonl`), `${header(OLD_ID)}\n`);
  await writeFile(join(root, `malformed_${ID}.jsonl`), "not json\n");
  await symlink(file, join(root, `linked_${ID}.jsonl`));
  assert.equal(await resolveHistorySession(profile, ID), await realpath(file));
  await writeFile(join(root, `duplicate_${ID}.jsonl`), `${header()}\n`);
  assert.equal(await resolveHistorySession(profile, ID), null);
});

test("resume scans beyond the latest 1000 files and rejects older duplicates", async (t) => {
  const { root, profile } = await fixture(t);
  const file = join(root, `old_${ID}.jsonl`);
  await writeFile(file, `${header()}\n`);
  await utimes(file, 1, 1);
  for (let i = 0; i < 1000; i++) {
    await writeFile(join(root, `${i}_${OLD_ID}.jsonl`), `${header(OLD_ID)}\n`);
  }
  const result = await listHistory(profile, "default");
  assert.equal(result.truncated, true);
  assert.equal(result.sessions.some((session) => session.id === ID), false);
  assert.equal(await resolveHistorySession(profile, ID), await realpath(file));
  await writeFile(join(root, `new_${ID}.jsonl`), `${header()}\n`);
  assert.equal(await resolveHistorySession(profile, ID), null);
});

test("resume fails closed when more than 10000 direct entries prevent a unique scan", async (t) => {
  const { root, profile } = await fixture(t);
  const file = join(root, `${ID}.jsonl`);
  await writeFile(file, `${header()}\n`);
  for (let i = 0; i < 9999; i++) await writeFile(join(root, `${i}.txt`), "");
  assert.equal(await resolveHistorySession(profile, ID), await realpath(file));
  assert.equal((await listHistory(profile, "default")).truncated, false);
  await writeSessionFolder(root, profile, "default", ID, "at-limit");
  assert.equal(await resolveHistorySession(profile, ID), await realpath(file));
  assert.equal((await listHistory(profile, "default")).truncated, false);
  assert.deepEqual(await listSessionFolders(root, profile, "default"), [{ id: ID, folder: "at-limit" }]);
  // Even excessive stale metadata does not consume the native budget or the
  // bounded set of exact metadata lookups.
  for (let i = 0; i < 10000; i++) await writeFile(join(root, ".session-folders", `${i}.stale`), "");
  await writeSessionFolder(root, profile, "default", ID, "updated");
  assert.deepEqual(await listSessionFolders(root, profile, "default"), [{ id: ID, folder: "updated" }]);
  assert.equal(await resolveHistorySession(profile, ID), await realpath(file));
  await writeFile(join(root, "overflow.txt"), "");
  assert.equal(await resolveHistorySession(profile, ID), null);
  assert.equal((await listHistory(profile, "default")).truncated, true);
});

test("folder sidecars are private, bounded, no-follow and independently atomic", async (t) => {
  const { root, profile } = await fixture(t);
  await writeFile(join(root, `${ID}.jsonl`), header());
  await writeFile(join(root, `${OLD_ID}.jsonl`), header(OLD_ID));
  assert.equal(await sessionFolderDirectory(profile), root);
  await Promise.all([writeSessionFolder(root, profile, "default", ID, "one"), writeSessionFolder(root, profile, "default", OLD_ID, "two")]);
  assert.equal((await listSessionFolders(root, profile, "default")).length, 2);
  const storage = join(root, ".session-folders");
  assert.equal((await stat(storage)).mode & 0o777, 0o700);
  const name = (await readdir(storage)).find((name) => name.startsWith(".session-folder-") && name.endsWith(`${ID}.json`));
  const path = join(storage, name);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const outside = join(root, "outside");
  const content = JSON.stringify({ id: ID, folder: "secret" });
  await writeFile(outside, content);
  await rm(path);
  await symlink(outside, path);
  await assert.rejects(writeSessionFolder(root, profile, "default", ID, "import", { importOnly: true }));
  assert.equal(await readFile(outside, "utf8"), content);
  assert.deepEqual((await listSessionFolders(root, profile, "default")).map(({ id }) => id), [OLD_ID]);
  await writeSessionFolder(root, profile, "default", ID, "replacement");
  assert.equal(await readFile(outside, "utf8"), content);
  await writeFile(path, "x".repeat(8193));
  assert.equal((await listSessionFolders(root, profile, "default")).length, 1);
  await writeFile(path, '{"id":');
  await assert.rejects(writeSessionFolder(root, profile, "default", ID, "import", { importOnly: true }));
  assert.equal(await readFile(path, "utf8"), '{"id":');
  assert.equal((await listSessionFolders(root, profile, "default")).length, 1);
  await rm(path);
  execFileSync("mkfifo", [path]);
  assert.equal((await listSessionFolders(root, profile, "default")).length, 1);
  await rm(path);
  await mkdir(path);
  await assert.rejects(writeSessionFolder(root, profile, "default", ID, "fail"));
  assert.equal((await readdir(storage)).some((name) => name.startsWith(".session-folder-tmp-")), false);
  await assert.rejects(writeSessionFolder(root, profile, "default", "../escape", "fail"));
  await writeSessionFolder(root, profile, "default", OLD_ID, "");
  await writeSessionFolder(root, profile, "default", OLD_ID, "");
  assert.deepEqual(await listSessionFolders(root, profile, "default"), [{ id: OLD_ID, folder: "" }]);
  const max = Array(12).fill("x".repeat(80)).join("/");
  assert.equal(normalizeSessionFolder(max), max);
});


test("folder storage rejects directory symlinks and non-directories; absent storage is empty", async (t) => {
  const { root, profile } = await fixture(t);
  assert.deepEqual(await listSessionFolders(root, profile, "default"), []);
  await writeSessionFolder(root, profile, "default", ID, "");
  assert.deepEqual(await readdir(root), [".session-folders"]);
  await rm(join(root, ".session-folders"), { recursive: true });
  const storage = join(root, ".session-folders");
  const outside = await mkdtemp(join(tmpdir(), "pi-folder-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, storage);
  await assert.rejects(listSessionFolders(root, profile, "default"));
  await assert.rejects(writeSessionFolder(root, profile, "default", ID, "no"));
  await assert.rejects(writeSessionFolder(root, profile, "default", ID, ""));
  assert.deepEqual(await readdir(outside), []);
  await rm(storage);
  await writeFile(storage, "not a directory");
  await assert.rejects(listSessionFolders(root, profile, "default"));
  await assert.rejects(writeSessionFolder(root, profile, "default", ID, "no"));
});


test("imports preserve assignments and tombstones and race safely with updates", async (t) => {
  const { root, profile } = await fixture(t);
  await writeFile(join(root, `${ID}.jsonl`), header());
  const write = (folder, importOnly = false) => writeSessionFolder(root, profile, "default", ID, folder, { importOnly });
  const imports = await Promise.all(Array.from({ length: 20 }, (_, i) => write(`legacy-${i}`, true)));
  assert.equal(new Set(imports).size, 1);
  assert.match(imports[0], /^legacy-/);
  assert.deepEqual(await listSessionFolders(root, profile, "default"), [{ id: ID, folder: imports[0] }]);
  await write("current");
  assert.equal(await write("stale", true), "current");
  await write("");
  assert.equal(await write("resurrected", true), "");
  assert.deepEqual(await listSessionFolders(root, { ...profile }, "default"), [{ id: ID, folder: "" }]);
  for (const folder of ["updated", ""]) {
    // Start from absent metadata to exercise either publication order.
    for (let i = 0; i < 10; i++) {
      await rm(join(root, ".session-folders"), { recursive: true });
      const [imported] = await Promise.all([write("migration", true), write(folder)]);
      assert.ok(["migration", folder].includes(imported));
      assert.deepEqual(await listSessionFolders(root, profile, "default"), [{ id: ID, folder }]);
      assert.equal(await write("late migration", true), folder);
    }
  }
  assert.equal((await readdir(join(root, ".session-folders"))).some((name) => name.startsWith(".session-folder-tmp-")), false);
});

test("deleteSessionFolder ungroups exact and nested labels and rejects empty folders", async (t) => {
  const { root, profile } = await fixture(t);
  const THIRD = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  await writeFile(join(root, `${ID}.jsonl`), header());
  await writeFile(join(root, `${OLD_ID}.jsonl`), header(OLD_ID));
  await writeFile(join(root, `${THIRD}.jsonl`), header(THIRD));
  await writeSessionFolder(root, profile, "default", ID, "Work/Agentbox");
  await writeSessionFolder(root, profile, "default", OLD_ID, "Work/Other");
  await writeSessionFolder(root, profile, "default", THIRD, "Personal");
  assert.equal(sessionFolderMatches("Work", "Work/Agentbox"), true);
  assert.equal(sessionFolderMatches("Work", "Work"), true);
  assert.equal(sessionFolderMatches("Work", "Workplace"), false);
  await assert.rejects(deleteSessionFolder(root, profile, "default", ""));
  await assert.rejects(deleteSessionFolder(root, profile, "default", " / / "));
  assert.deepEqual(await deleteSessionFolder(root, profile, "default", "Missing"), { folder: "Missing", ungrouped: [] });
  const nested = await deleteSessionFolder(root, profile, "default", "Work");
  assert.equal(nested.folder, "Work");
  assert.deepEqual(new Set(nested.ungrouped.map((item) => item.id)), new Set([ID, OLD_ID]));
  assert.ok(nested.ungrouped.every((item) => item.folder === ""));
  assert.deepEqual(await listSessionFolders(root, profile, "default"), [
    { id: ID, folder: "" },
    { id: OLD_ID, folder: "" },
    { id: THIRD, folder: "Personal" },
  ].sort((a, b) => a.id.localeCompare(b.id)));
  assert.equal(await writeSessionFolder(root, profile, "default", ID, "resurrect", { importOnly: true }), "");
});

test("moveHistorySession rewrites cwd into another profile sessionDir and folder", async (t) => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "pi-move-src-"));
  const targetRoot = await mkdtemp(join(tmpdir(), "pi-move-dst-"));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  t.after(() => rm(targetRoot, { recursive: true, force: true }));
  const source = { cwd: "/workspace", sessionDir: sourceRoot };
  const target = { cwd: "/workspace/agentbox", sessionDir: targetRoot };
  const file = join(sourceRoot, `2026-01-02T03-04-05-000Z_${ID}.jsonl`);
  const original = `${header(ID, "/workspace")}\n${JSON.stringify({ type: "session_info", name: "Moved chat" })}\n`;
  await writeFile(file, original);
  await writeSessionFolder(sourceRoot, source, "default", ID, "Legacy");
  await archiveHistory(source, ID);

  const result = await moveHistorySession(source, "default", target, "agentbox", ID, {
    folder: "Work/Inbox", maxBytes: 4096,
  });
  assert.deepEqual(result, {
    id: ID, profile: "agentbox", cwd: "/workspace/agentbox", folder: "Work/Inbox", archived: true,
  });
  assert.equal(await resolveHistorySession(source, ID), null);
  const moved = await resolveHistorySession(target, ID, { details: true });
  assert.equal(moved.path, join(targetRoot, `2026-01-02T03-04-05-000Z_${ID}.jsonl`));
  assert.equal(moved.cwd, "/workspace/agentbox");
  const lines = (await readFile(moved.path, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(lines[0].cwd, "/workspace/agentbox");
  assert.equal(lines[0].id, ID);
  assert.equal(lines[1].name, "Moved chat");
  assert.equal((await listHistory(target, "agentbox", { includeArchived: true })).sessions[0].archived, true);
  assert.deepEqual(await listSessionFolders(targetRoot, target, "agentbox"), [{ id: ID, folder: "Work/Inbox" }]);
  assert.equal((await readdir(sourceRoot)).some((name) => name.endsWith(".jsonl")), false);

  // Idempotent retry keeps the destination and refreshes the folder label.
  const again = await moveHistorySession(source, "default", target, "agentbox", ID, {
    folder: "", maxBytes: 4096,
  });
  assert.equal(again.folder, "");
  assert.deepEqual(await listSessionFolders(targetRoot, target, "agentbox"), [{ id: ID, folder: "" }]);
});

test("moveHistorySession rejects same profile, missing source, and oversized history", async (t) => {
  const { root, profile } = await fixture(t);
  const targetRoot = await mkdtemp(join(tmpdir(), "pi-move-bad-"));
  t.after(() => rm(targetRoot, { recursive: true, force: true }));
  const target = { cwd: "/workspace/agentbox", sessionDir: targetRoot };
  await writeFile(join(root, `${ID}.jsonl`), `${header()}\n`);
  await assert.rejects(moveHistorySession(profile, "default", profile, "default", ID, { maxBytes: 4096 }));
  await assert.rejects(moveHistorySession(profile, "default", target, "agentbox", OLD_ID, { maxBytes: 4096 }));
  await assert.rejects(moveHistorySession(profile, "default", target, "agentbox", ID, { maxBytes: 10 }));
  assert.equal(await resolveHistorySession(profile, ID), join(root, `${ID}.jsonl`));
  assert.equal(await resolveHistorySession(target, ID), null);
});
