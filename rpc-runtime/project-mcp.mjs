import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PROFILE_NAME_RE } from "./discover-profiles.mjs";

// Wire format consumed by runtime/pi-mcp.mjs. This is a visibility filter,
// never a grant, and is small enough to pass to the child and its task jobs.
export const PROJECT_MCP_ENV = "PI_AGENTBOX_PROJECT_MCP_HIDDEN";
export const MAX_PROJECT_MCP_BYTES = 16 * 1024;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function managedMcpServerNames(config) {
  if (!object(config?.servers)) return [];
  return Object.entries(config.servers)
    .filter(([name, entry]) => PROFILE_NAME_RE.test(name) && object(entry) && entry.disabled !== true)
    .map(([name]) => name).sort();
}

export function validateHiddenMcp(hidden) {
  const invalid = () => { throw new Error("Use one entry per server, with null to hide all tools or a list of exact tool names."); };
  if (!Array.isArray(hidden) || hidden.length > 64) invalid();
  const servers = new Set();
  for (const entry of hidden) {
    if (!object(entry) || Object.keys(entry).length !== 2 || !Object.hasOwn(entry, "server") || !Object.hasOwn(entry, "tools")
      || typeof entry.server !== "string" || !PROFILE_NAME_RE.test(entry.server) || servers.has(entry.server)) invalid();
    servers.add(entry.server);
    if (entry.tools === null) continue;
    const tools = entry.tools;
    if (!Array.isArray(tools) || tools.length < 1 || tools.length > 1024 || new Set(tools).size !== tools.length
      || tools.some((name) => typeof name !== "string" || name.length === 0 || Buffer.byteLength(name) > 256 || /[\x00-\x1f\x7f]/.test(name))) invalid();
  }
  if (Buffer.byteLength(JSON.stringify(hidden)) > MAX_PROJECT_MCP_BYTES) throw new Error("Project MCP visibility exceeds 16 KiB.");
  return hidden;
}

async function load(path) {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PROJECT_MCP_BYTES + 64) throw new Error("Invalid project MCP settings file");
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("Project MCP settings changed while loading");
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset)));
    if (!object(value) || value.version !== 1) throw new Error("Invalid project MCP settings");
    return validateHiddenMcp(value.hidden);
  } finally { await handle.close(); }
}

async function persist(dir, path, hidden) {
  if (!hidden.length) return rm(path, { force: true });
  const body = JSON.stringify({ version: 1, hidden }) + "\n";
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(dir, ".update-"));
  try {
    const file = join(temp, "settings.json");
    await writeFile(file, body, { mode: 0o600, flag: "wx" });
    await rename(file, path);
  } finally { await rm(temp, { recursive: true, force: true }).catch(() => {}); }
}

export function createProjectMcpStore(dir, servers) {
  let writes = Promise.resolve();
  const configured = new Set(servers);
  const settingsPath = (project) => {
    if (typeof project !== "string" || !PROFILE_NAME_RE.test(project)) throw new Error("Invalid project MCP settings key");
    // Escape case-sensitive profile IDs even on case-insensitive filesystems.
    return join(dir, `${Buffer.from(project).toString("hex")}.json`);
  };
  return {
    read(project) { return load(settingsPath(project)); },
    write(project, hidden) {
      const update = writes.then(async () => {
        const path = settingsPath(project);
        const saved = hidden.some(({ server }) => !configured.has(server)) ? await load(path) : [];
        if (hidden.some(({ server }) => !configured.has(server) && !saved.some((entry) => entry.server === server))) return false;
        await persist(dir, path, hidden);
        return true;
      });
      writes = update.catch(() => {});
      return update;
    },
  };
}
