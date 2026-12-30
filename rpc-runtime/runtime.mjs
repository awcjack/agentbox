import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, writeFile, rename, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:http";
import { normalize as normalizePath } from "node:path";
import { createHistorySync, retentionAction } from "./history-sync.mjs";
import { createHistoryPages, PageError } from "./history-pages.mjs";
import { preparePrivateHistory, changeStoredHistory, normalizeSessionFolder, sessionFolderDirectory, writeSessionFolder, listSessionFolders, deleteSessionFolder, sessionFolderMatches, archiveHistory, listHistory, moveHistorySession, resolveHistorySession, rebaseHistorySession, createConversationHistory, ConversationHistoryError, conversationBranch, conversationDraft, NATIVE_SESSION_ID_RE } from "./history.mjs";
import { isDeepStrictEqual } from "node:util";
import { browseFolders, containsFolder, selectFolder } from "./folders.mjs";
import { spawnWithSessionCaches, buildSandboxLaunch, validateHistoryRoot, SANDBOX_OUTPUT_PATH } from "./sandbox.mjs";
import { serveCodexAuth } from "./codex-auth.mjs";
import { DownloadError, readWorkspaceDownload } from "./downloads.mjs";
import { createBrowserClient } from "./browser-channel.mjs";
import { createEvidenceStore } from "./browser-evidence.mjs";
import { createPostBroker } from "./post-broker.mjs";
import { pathToFileURL } from "node:url";
import { createFileDefaultsStore, projectDefaults } from "./defaults-store.mjs";
import { serveDefaultsChannel } from "./defaults-channel.mjs";
import { createDefaultsAuthority } from "./defaults-authority.mjs";
import { discoverOrphanSessionDirs, discoverWorkspaceProfiles, PROFILE_NAME_RE } from "./discover-profiles.mjs";
import { resourcePolicy, SessionResources } from "./resources.mjs";
import { messageTitle } from "./web/session-title.mjs";
import { createProjectMcpStore, managedMcpServerNames, MAX_PROJECT_MCP_BYTES, PROJECT_MCP_ENV, validateHiddenMcp } from "./project-mcp.mjs";

import { TASK_ID_RE, workflowTasks, visitTaskHistories, sessionUsage } from "./usage.mjs";
const MAX_ENTRIES = 10_000;

function taskIds(details) {
  return [details?.jobs, details?.results].flatMap((items) => Array.isArray(items)
    ? items.filter((item) => TASK_ID_RE.test(item?.taskId ?? "")).map((item) => item.taskId) : []);
}

// Progress alone is not authority: its call must exist on the current parent branch.
function parentTasks(data, progress, nativeSessionId) {
  if (!Array.isArray(data?.entries) || data.entries.length > MAX_ENTRIES) throw new Error("invalid parent snapshot");
  return workflowTasks(conversationBranch(data), progress, nativeSessionId);
}

async function readSubagentHistory(profile, taskId, maxBytes) {
  let match;
  await visitTaskHistories(profile, new Set([taskId]), maxBytes, (_, { entries }) => {
    const leafId = entries.at(-1)?.id ?? null;
    const branch = conversationBranch({ entries, leafId });
    match = { leafId, messages: branch.filter(entry => entry.type === "message").map(({ id, parentId, message }) => ({ entryId: id, parentId, message })) };
  });
  if (!match) throw new Error("history unavailable");
  return match;
}

const WEB_DIR = new URL("./web/", import.meta.url);
const WEB_ASSET_DENY = new Set([
  "README.md",
  "browser-smoke.mjs",
  "MERMAID.LICENSE.txt",
  "MERMAID.VENDOR.txt",
]);
function webAssetType(name) {
  if (name.endsWith(".html")) return "text/html; charset=utf-8";
  if (name.endsWith(".mjs") || name.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (name.endsWith(".css")) return "text/css; charset=utf-8";
  if (name.endsWith(".svg")) return "image/svg+xml";
  return null;
}
function isDeniedWebAsset(name) {
  return WEB_ASSET_DENY.has(name) || name.endsWith(".test.mjs") || name.endsWith(".md");
}
const WEB_ASSETS = new Map();
for (const name of readdirSync(WEB_DIR)) {
  if (isDeniedWebAsset(name)) continue;
  const type = webAssetType(name);
  if (!type) continue;
  const data = readFileSync(new URL(name, WEB_DIR));
  WEB_ASSETS.set(name === "index.html" ? "/" : `/${name}`, { type, data });
}

const DEFAULT_ALLOWED_COMMANDS = [
  "abort",
  "abort_bash",
  "abort_retry",
  "bash",
  "clear_queue",
  "compact",
  "cycle_model",
  "cycle_thinking_level",
  "follow_up",
  "get_available_models",
  "get_available_thinking_levels",
  "get_commands",
  "get_entries",
  "get_fork_messages",
  "get_last_assistant_text",
  "get_messages",
  "get_session_stats",
  "get_state",
  "get_tree",
  "prompt",
  "set_auto_compaction",
  "set_auto_retry",
  "set_follow_up_mode",
  "set_model",
  "set_context_window",
  "set_thinking_level",
  "set_session_name",
  "set_steering_mode",
  "steer",
];

const KNOWN_COMMANDS = new Set([
  ...DEFAULT_ALLOWED_COMMANDS,
  "clone",
  "export_html",
  "extension_ui_response",
  "fork",
  "new_session",
  "switch_session",
]);

// These commands escape the supervisor's session ownership or filesystem policy.
// User-initiated shell (`bash` / web `!` prefix) is allowed: it mirrors Pi TUI
// and OpenCode direct execution for the authenticated operator, not LLM tools.
const HARD_FORBIDDEN_COMMANDS = new Set([
  "clone",
  "export_html",
  "extension_ui_response",
  "fork",
  "new_session",
  "switch_session",
]);

const READ_COMMANDS = new Set([
  "get_available_models",
  "get_available_thinking_levels",
  "get_commands",
  "get_entries",
  "get_fork_messages",
  "get_last_assistant_text",
  "get_messages",
  "get_session_stats",
  "get_state",
  "get_tree",
]);

const RESTORE_SETTINGS = Symbol("restore conversation settings");
const RESTORE_COMMANDS = new Set(["get_state", "get_commands", "set_model", "set_context_window", "set_thinking_level", "set_auto_compaction", "set_steering_mode", "set_follow_up_mode"]);
const RESTORE_MODE_PROMPTS = new Set(["/auto on", "/auto off", "/auto review", "/fast on", "/fast off"]);

function modeSelection(mode) {
  return mode == null ? null : mode.review ? "review" : mode.enabled ? "on" : "off";
}

async function restoreMode(child, name, choice) {
  const status = () => name === "auto" ? child.autoMode : child.fastMode;
  if (choice === null || choice === modeSelection(status()) || (choice === "off" && !status()?.available)) return;
  // Never send a slash command that Pi could treat as a model prompt. Require
  // both the managed status and a registered extension command on the child.
  const failure = () => new HttpError(409, "settings_restore_failed", `Pi did not preserve conversation ${name} mode`);
  if (!status()?.available) throw failure();
  const commands = await child.sendCommand({ type: "get_commands" }, RESTORE_SETTINGS);
  if (!commands.success || !Array.isArray(commands.data?.commands)
    || !commands.data.commands.some((command) => command?.name === name && command.source === "extension")) throw failure();
  const result = await child.sendCommand({ type: "prompt", message: `/${name} ${choice}` }, RESTORE_SETTINGS);
  if (!result.success || result.data?.disposition !== "handled" || modeSelection(status()) !== choice) throw failure();
}

async function restoreMetadataSelection(child, selection, nativeSessionId) {
  const state = await child.sendCommand({ type: "get_state" }, RESTORE_SETTINGS);
  if (!state.success || state.data?.sessionId !== nativeSessionId || state.data.isStreaming !== false || state.data.isCompacting !== false
    || state.data.pendingMessageCount !== 0 || child.pendingUi.size || child.agentBusy) throw new HttpError(409, "settings_unavailable", "Pi was not ready to restore the saved selection");
  const { model, thinkingLevel, fast } = selection;
  if (state.data.model?.provider !== model.provider || state.data.model?.id !== model.id) {
    const result = await child.sendCommand({ type: "set_model", provider: model.provider, modelId: model.id }, RESTORE_SETTINGS);
    if (!result.success) return; // The saved model is no longer available. Keep Pi's fallback.
  }
  if (thinkingLevel !== undefined) await child.sendCommand({ type: "set_thinking_level", level: thinkingLevel }, RESTORE_SETTINGS);
  if (fast && child.fastMode?.available && child.profile.allowedCommands.has("prompt")) {
    await restoreMode(child, "fast", fast);
  }
}

function conversationSettings(state) {
  if (typeof state.model?.provider !== "string" || typeof state.model?.id !== "string"
    || typeof state.thinkingLevel !== "string" || typeof state.autoCompactionEnabled !== "boolean"
    || !["all", "one-at-a-time"].includes(state.steeringMode) || !["all", "one-at-a-time"].includes(state.followUpMode)) {
    throw new HttpError(409, "settings_unavailable", "Pi did not report restorable conversation settings");
  }
  return { model: { provider: state.model.provider, id: state.model.id }, thinkingLevel: state.thinkingLevel,
    contextTokens: state.contextLimits && Number.isSafeInteger(state.model.contextWindow)
      && state.model.contextWindow !== state.contextLimits.defaultTokens ? state.model.contextWindow : null,
    autoCompactionEnabled: state.autoCompactionEnabled, steeringMode: state.steeringMode, followUpMode: state.followUpMode };
}

function checkNativePrecondition(request, session, currentSession) {
  const expected = request.headers["x-pi-session-id"];
  if (expected === undefined) return; // Shipped clients did not send this header.
  if (typeof expected !== "string" || !NATIVE_SESSION_ID_RE.test(expected)) throw new HttpError(400, "invalid_session_precondition", "X-Pi-Session-Id must be a native session UUID");
  if (currentSession !== session || expected.toLowerCase() !== session.nativeSessionId.toLowerCase()) {
    throw new HttpError(409, "conversation_stale", "native session changed; refresh before sending a write");
  }
}

const SCOPES = new Set([
  "*",
  "profiles:read",
  "sessions:create",
  "sessions:read",
  "sessions:write",
  "sessions:delete",
  "sessions:purge",
  "browser:read",
  "browser:control",
  "browser:settings",
  "browser:evidence",
]);

const DIALOG_METHODS = new Set(["confirm", "editor", "input", "select"]);
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SAFE_CHILD_ENV = Object.freeze({
  HOME: "/home/agent",
  XDG_CONFIG_HOME: "/home/agent/.config",
  XDG_CACHE_HOME: "/home/agent/.cache",
  USER: "agent",
  LOGNAME: "agent",
  SHELL: "/bin/bash",
  PATH: "/run/wrappers/bin:/home/agent/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/home/agent/.local/bin:/home/agent/.bun/bin:/home/agent/.cargo/bin:/bin:/usr/bin:/usr/local/bin",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
  TERM: "xterm-256color",
  TMPDIR: "/tmp",
  SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  NIX_SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
});

const DEFAULT_LIMITS = Object.freeze({
  maxSessions: 16,
  maxSseClients: 8,
  maxBodyBytes: 256 * 1024,
  maxRecordBytes: 2 * 1024 * 1024,
  maxEvents: 1_000,
  maxEventBytes: 8 * 1024 * 1024,
  maxStderrBytes: 64 * 1024,
  maxPendingCommands: 32,
  maxPendingUi: 32,
  commandTimeoutMs: 30_000,
  idleTimeoutMs: 30 * 60_000,
  cleanupIntervalMs: 30_000,
  sseHeartbeatMs: 15_000,
  shutdownGraceMs: 5_000,
  killGraceMs: 2_000,
  requestTimeoutMs: 35_000,
});

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}

function assertKnownKeys(value, allowed, label) {
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown !== undefined) throw new Error(`${label} contains unknown key ${unknown}`);
}

function integer(value, fallback, label, min, max) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}`);
  }
  return result;
}

function stringArray(value, fallback, label) {
  const result = value ?? fallback;
  if (!Array.isArray(result) || result.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  return [...new Set(result)];
}

function normalizeCommands(value, fallback, label) {
  const commands = stringArray(value, fallback, label);
  for (const command of commands) {
    if (!KNOWN_COMMANDS.has(command)) throw new Error(`${label} contains unknown command ${command}`);
    if (HARD_FORBIDDEN_COMMANDS.has(command)) throw new Error(`${label} contains forbidden command ${command}`);
  }
  return new Set(commands);
}

function validateProfileDirectories(profiles, sandbox) {
  if (profiles.size === 0) throw new Error("piRpcApi.profiles must define at least one profile");
  if ([...profiles.values()].some((profile) => profile.sshAgentForwarding)) {
    for (const owner of profiles.values()) {
      for (const source of [sandbox.sshAgentSocket, sandbox.sshKnownHostsPath]) {
        if (typeof source === "string" && (containsFolder(source, normalizePath(owner.cwd)) ||
            (owner.sessionDir !== undefined && containsFolder(source, owner.sessionDir)))) {
          throw new Error("SSH sources must not be inside any profile workspace or session directory");
        }
      }
    }
  }
  const ownedSessionDirs = [];
  for (const [name, profile] of profiles) {
    if (profile.sshAgentForwarding && (!sandbox.enable || sandbox.sshAgentSocket === null)) {
      throw new Error(`profile ${name} SSH forwarding requires sandbox.enable and sandbox.sshAgentSocket`);
    }
    if (sandbox.enable && (typeof profile.sessionDir !== "string" || !profile.sessionDir.startsWith("/") ||
        profile.sessionDir.includes("\0") || normalizePath(profile.sessionDir) !== profile.sessionDir)) {
      throw new Error(`piRpcApi.profiles.${name}.sessionDir must be a normalized absolute path when sandbox is enabled`);
    }
    if (profile.sessionDir === undefined) continue;
    for (const owner of ownedSessionDirs) {
      if (profile.sessionDir === owner.path || profile.sessionDir.startsWith(`${owner.path}/`) || owner.path.startsWith(`${profile.sessionDir}/`)) {
        throw new Error(`profile session directories must not overlap (${owner.name} and ${name})`);
      }
    }
    ownedSessionDirs.push({ name, path: profile.sessionDir });
  }
}

export function normalizeConfig(runtimeConfig, environment = process.env, dependencies = {}) {
  const root = assertObject(runtimeConfig, "runtime config");
  // The managed browser extension owns validation of the browser section.
  assertKnownKeys(root, new Set(["version", "defaults", "servers", "piRpcApi", "browser"]), "runtime config");
  const raw = assertObject(root.piRpcApi, "piRpcApi");
  assertKnownKeys(raw, new Set(["host", "port", "executable", "allowedOrigins", "auth", "allowedCommands", "profiles", "autoDiscoverProfiles", "limits", "sandbox", "retention", "restoreSessions", "resourcePresets", "resourceDefaults"]), "piRpcApi");
  if (raw.restoreSessions !== undefined && typeof raw.restoreSessions !== "boolean") throw new Error("piRpcApi.restoreSessions must be a boolean");
  const policy = raw.retention === undefined ? {} : assertObject(raw.retention, "piRpcApi.retention");
  assertKnownKeys(policy, new Set(["enable", "archiveAfterDays", "deleteArchivedAfterDays", "cleanupIntervalHours"]), "piRpcApi.retention");
  if (policy.enable !== undefined && typeof policy.enable !== "boolean") throw new Error("piRpcApi.retention.enable must be a boolean");
  const retention = {
    enable: policy.enable ?? false,
    archiveAfterDays: integer(policy.archiveAfterDays, 60, "retention.archiveAfterDays", 0, 36500),
    deleteArchivedAfterDays: integer(policy.deleteArchivedAfterDays, 0, "retention.deleteArchivedAfterDays", 0, 36500),
    cleanupIntervalHours: integer(policy.cleanupIntervalHours, 24, "retention.cleanupIntervalHours", 1, 168),
  };
  const sandboxRaw = raw.sandbox === undefined ? {} : assertObject(raw.sandbox, "piRpcApi.sandbox");
  assertKnownKeys(sandboxRaw, new Set(["enable", "nixBuilds", "executable", "readOnlyPaths", "readWritePaths", "sshAgentSocket", "sshKnownHostsPath"]), "piRpcApi.sandbox");
  if (sandboxRaw.enable !== undefined && typeof sandboxRaw.enable !== "boolean") {
    throw new Error("piRpcApi.sandbox.enable must be a boolean");
  }
  if (sandboxRaw.nixBuilds !== undefined && typeof sandboxRaw.nixBuilds !== "boolean") {
    throw new Error("piRpcApi.sandbox.nixBuilds must be a boolean");
  }
  if (sandboxRaw.nixBuilds && !sandboxRaw.enable) {
    throw new Error("piRpcApi.sandbox.nixBuilds requires sandbox.enable");
  }
  for (const key of ["readOnlyPaths", "readWritePaths"]) {
    if (sandboxRaw[key] !== undefined && !Array.isArray(sandboxRaw[key])) {
      throw new Error(`piRpcApi.sandbox.${key} must be an array of non-empty strings`);
    }
  }
  const sandbox = {
    enable: sandboxRaw.enable ?? false,
    nixBuilds: sandboxRaw.nixBuilds ?? false,
    ...(environment.PI_RPC_DISK_CACHES === "1" ? { diskCaches: true } : {}),
    executable: sandboxRaw.executable ?? environment.PI_RPC_SANDBOX_EXECUTABLE,
    readOnlyPaths: stringArray(sandboxRaw.readOnlyPaths, [], "piRpcApi.sandbox.readOnlyPaths"),
    readWritePaths: stringArray(sandboxRaw.readWritePaths, [], "piRpcApi.sandbox.readWritePaths"),
    sshAgentSocket: sandboxRaw.sshAgentSocket ?? null,
    sshKnownHostsPath: sandboxRaw.sshKnownHostsPath === undefined ? "/home/agent/.ssh/known_hosts" : sandboxRaw.sshKnownHostsPath,
  };
  for (const key of ["sshAgentSocket", "sshKnownHostsPath"]) {
    const path = sandbox[key];
    if (key === "sshAgentSocket" && path === null) continue;
    if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0") || normalizePath(path) !== path) {
      throw new Error(`piRpcApi.sandbox.${key} must be a normalized absolute path`);
    }
  }
  if ((sandbox.enable || sandbox.executable !== undefined) &&
      (typeof sandbox.executable !== "string" || !sandbox.executable.startsWith("/") || sandbox.executable.includes("\0"))) {
    throw new Error("piRpcApi.sandbox.executable must be an absolute path");
  }
  for (const key of ["readOnlyPaths", "readWritePaths"]) {
    for (const path of sandbox[key]) {
      if (!path.startsWith("/") || path.includes("\0") || normalizePath(path) !== path) {
        throw new Error(`piRpcApi.sandbox.${key} must contain normalized absolute paths`);
      }
    }
  }
  const auth = assertObject(raw.auth, "piRpcApi.auth");
  assertKnownKeys(auth, new Set(["tokens"]), "piRpcApi.auth");
  if (!Array.isArray(auth.tokens) || auth.tokens.length === 0) {
    throw new Error("piRpcApi.auth.tokens must be a non-empty array");
  }

  const seenHashes = new Set();
  const authEnvironmentNames = new Set();
  const tokens = auth.tokens.map((entry, index) => {
    const token = assertObject(entry, `piRpcApi.auth.tokens[${index}]`);
    assertKnownKeys(token, new Set(["sha256", "sha256Env", "tokenEnv", "scopes"]), `piRpcApi.auth.tokens[${index}]`);
    if ([token.sha256, token.sha256Env, token.tokenEnv].filter((value) => value !== undefined).length !== 1) {
      throw new Error(`piRpcApi.auth.tokens[${index}] must set exactly one of sha256, sha256Env or tokenEnv`);
    }
    let hash = token.sha256;
    if (token.sha256Env !== undefined) {
      if (typeof token.sha256Env !== "string" || !ENV_NAME_RE.test(token.sha256Env)) {
        throw new Error(`piRpcApi.auth.tokens[${index}].sha256Env must name an environment variable`);
      }
      authEnvironmentNames.add(token.sha256Env);
      hash = environment[token.sha256Env];
      if (hash === undefined) {
        throw new Error(`piRpcApi.auth.tokens[${index}] requires environment variable ${token.sha256Env}`);
      }
    }
    if (token.tokenEnv !== undefined) {
      if (typeof token.tokenEnv !== "string" || !ENV_NAME_RE.test(token.tokenEnv)) {
        throw new Error(`piRpcApi.auth.tokens[${index}].tokenEnv must name an environment variable`);
      }
      authEnvironmentNames.add(token.tokenEnv);
      const secret = environment[token.tokenEnv];
      if (typeof secret !== "string" || !/^[\x21-\x7e]+$/.test(secret)) {
        throw new Error(`piRpcApi.auth.tokens[${index}] requires a non-empty printable token without whitespace in ${token.tokenEnv}`);
      }
      hash = createHash("sha256").update(secret, "utf8").digest("hex");
    }
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/i.test(hash)) {
      throw new Error(`piRpcApi.auth.tokens[${index}].sha256 must be a SHA-256 hex digest`);
    }
    const normalizedHash = hash.toLowerCase();
    if (seenHashes.has(normalizedHash)) throw new Error("piRpcApi.auth.tokens contains a duplicate digest");
    seenHashes.add(normalizedHash);
    const scopes = stringArray(token.scopes, [], `piRpcApi.auth.tokens[${index}].scopes`);
    const unknownScope = scopes.find((scope) => !SCOPES.has(scope));
    if (unknownScope !== undefined) throw new Error(`piRpcApi.auth.tokens[${index}].scopes contains unknown scope ${unknownScope}`);
    return { digest: Buffer.from(normalizedHash, "hex"), scopes: new Set(scopes) };
  });

  const allowedCommands = normalizeCommands(raw.allowedCommands, DEFAULT_ALLOWED_COMMANDS, "piRpcApi.allowedCommands");
  const profilesRaw = assertObject(raw.profiles, "piRpcApi.profiles");
  const profiles = new Map();
  for (const [name, entry] of Object.entries(profilesRaw)) {
    if (!PROFILE_NAME_RE.test(name)) throw new Error(`invalid profile name ${name}`);
    const profile = assertObject(entry, `piRpcApi.profiles.${name}`);
    assertKnownKeys(profile, new Set(["cwd", "sessionDir", "args", "env", "envReferences", "allowedCommands", "sshAgentForwarding"]), `piRpcApi.profiles.${name}`);
    if (typeof profile.cwd !== "string" || !profile.cwd.startsWith("/")) {
      throw new Error(`piRpcApi.profiles.${name}.cwd must be an absolute path`);
    }
    if (profile.sessionDir !== undefined && (typeof profile.sessionDir !== "string" || !profile.sessionDir.startsWith("/"))) {
      throw new Error(`piRpcApi.profiles.${name}.sessionDir must be an absolute path`);
    }
    const sessionDir = profile.sessionDir === undefined ? undefined : normalizePath(profile.sessionDir);
    if (sessionDir !== undefined && sessionDir !== profile.sessionDir) {
      throw new Error(`piRpcApi.profiles.${name}.sessionDir must be normalized`);
    }
    if (profile.sshAgentForwarding !== undefined && typeof profile.sshAgentForwarding !== "boolean") {
      throw new Error(`piRpcApi.profiles.${name}.sshAgentForwarding must be a boolean`);
    }
    const args = stringArray(profile.args, [], `piRpcApi.profiles.${name}.args`);
    const ownsSessionOption = (arg) => [
      "--continue",
      "--fork",
      "--mode",
      "--name",
      "--no-session",
      "--resume",
      "--session",
      "--session-id",
      "--session-dir",
      "-c",
      "-n",
      "-r",
    ].some((option) => arg === option || (option.startsWith("--") && arg.startsWith(`${option}=`)));
    if (args.some(ownsSessionOption)) {
      throw new Error(`piRpcApi.profiles.${name}.args contains a supervisor-owned option`);
    }
    const env = profile.env === undefined ? {} : assertObject(profile.env, `piRpcApi.profiles.${name}.env`);
    if (Object.entries(env).some(([key, value]) => !ENV_NAME_RE.test(key) || typeof value !== "string")) {
      throw new Error(`piRpcApi.profiles.${name}.env must map environment variable names to strings`);
    }
    if (Object.keys(env).some((key) => authEnvironmentNames.has(key))) {
      throw new Error(`piRpcApi.profiles.${name}.env must not define an RPC authentication variable`);
    }
    const envReferences = profile.envReferences === undefined
      ? {}
      : assertObject(profile.envReferences, `piRpcApi.profiles.${name}.envReferences`);
    const resolvedEnv = { ...env };
    for (const [destination, source] of Object.entries(envReferences)) {
      if (!ENV_NAME_RE.test(destination) || typeof source !== "string" || !ENV_NAME_RE.test(source)) {
        throw new Error(`piRpcApi.profiles.${name}.envReferences must map environment variable names to environment variable names`);
      }
      if (authEnvironmentNames.has(source) || authEnvironmentNames.has(destination)) {
        throw new Error(`piRpcApi.profiles.${name}.envReferences must not expose an RPC authentication variable`);
      }
      if (Object.hasOwn(resolvedEnv, destination)) {
        throw new Error(`piRpcApi.profiles.${name} defines ${destination} in both env and envReferences`);
      }
      const value = environment[source];
      if (typeof value !== "string" || value.length === 0) {
        throw new Error(`piRpcApi.profiles.${name}.envReferences requires environment variable ${source}`);
      }
      resolvedEnv[destination] = value;
    }
    const profileCommands = profile.allowedCommands === undefined
      ? new Set(allowedCommands)
      : normalizeCommands(profile.allowedCommands, [], `piRpcApi.profiles.${name}.allowedCommands`);
    for (const command of profileCommands) {
      if (!allowedCommands.has(command)) throw new Error(`profile ${name} cannot add command ${command}`);
    }
    profiles.set(name, {
      cwd: profile.cwd,
      allowSubdirectories: true,
      sessionDir,
      args,
      env: resolvedEnv,
      sshAgentForwarding: profile.sshAgentForwarding ?? false,
      allowedCommands: profileCommands,
    });
  }

  const discoveredProfiles = [];
  let refreshProfiles;
  if (raw.autoDiscoverProfiles !== undefined) {
    const discovery = assertObject(raw.autoDiscoverProfiles, "piRpcApi.autoDiscoverProfiles");
    assertKnownKeys(discovery, new Set([
      "enable", "root", "sessionDirPrefix", "exclude", "excludePrefixes", "maxProfiles",
      "args", "env", "envReferences", "allowedCommands", "sshAgentForwarding",
    ]), "piRpcApi.autoDiscoverProfiles");
    if (discovery.enable !== true && discovery.enable !== false) {
      throw new Error("piRpcApi.autoDiscoverProfiles.enable must be a boolean");
    }
    if (discovery.sshAgentForwarding !== undefined && typeof discovery.sshAgentForwarding !== "boolean") {
      throw new Error("piRpcApi.autoDiscoverProfiles.sshAgentForwarding must be a boolean");
    }
    if (discovery.enable) {
      if (typeof discovery.root !== "string" || !discovery.root.startsWith("/")) {
        throw new Error("piRpcApi.autoDiscoverProfiles.root must be an absolute path");
      }
      if (typeof discovery.sessionDirPrefix !== "string" || !discovery.sessionDirPrefix.startsWith("/")) {
        throw new Error("piRpcApi.autoDiscoverProfiles.sessionDirPrefix must be an absolute path");
      }
      const templateArgs = stringArray(discovery.args, [], "piRpcApi.autoDiscoverProfiles.args");
      const ownsSessionOption = (arg) => [
        "--continue", "--fork", "--mode", "--name", "--no-session", "--resume", "--session",
        "--session-id", "--session-dir", "-c", "-n", "-r",
      ].some((option) => arg === option || (option.startsWith("--") && arg.startsWith(`${option}=`)));
      if (templateArgs.some(ownsSessionOption)) {
        throw new Error("piRpcApi.autoDiscoverProfiles.args contains a supervisor-owned option");
      }
      const templateEnv = discovery.env === undefined
        ? {}
        : assertObject(discovery.env, "piRpcApi.autoDiscoverProfiles.env");
      if (Object.entries(templateEnv).some(([key, value]) => !ENV_NAME_RE.test(key) || typeof value !== "string")) {
        throw new Error("piRpcApi.autoDiscoverProfiles.env must map environment variable names to strings");
      }
      if (Object.keys(templateEnv).some((key) => authEnvironmentNames.has(key))) {
        throw new Error("piRpcApi.autoDiscoverProfiles.env must not define an RPC authentication variable");
      }
      const templateEnvReferences = discovery.envReferences === undefined
        ? {}
        : assertObject(discovery.envReferences, "piRpcApi.autoDiscoverProfiles.envReferences");
      const resolvedTemplateEnv = { ...templateEnv };
      for (const [destination, source] of Object.entries(templateEnvReferences)) {
        if (!ENV_NAME_RE.test(destination) || typeof source !== "string" || !ENV_NAME_RE.test(source)) {
          throw new Error("piRpcApi.autoDiscoverProfiles.envReferences must map environment variable names to environment variable names");
        }
        if (authEnvironmentNames.has(source) || authEnvironmentNames.has(destination)) {
          throw new Error("piRpcApi.autoDiscoverProfiles.envReferences must not expose an RPC authentication variable");
        }
        if (Object.hasOwn(resolvedTemplateEnv, destination)) {
          throw new Error(`piRpcApi.autoDiscoverProfiles defines ${destination} in both env and envReferences`);
        }
        const value = environment[source];
        if (typeof value !== "string" || value.length === 0) {
          throw new Error(`piRpcApi.autoDiscoverProfiles.envReferences requires environment variable ${source}`);
        }
        resolvedTemplateEnv[destination] = value;
      }
      const templateCommands = discovery.allowedCommands === undefined
        ? new Set(allowedCommands)
        : normalizeCommands(discovery.allowedCommands, [], "piRpcApi.autoDiscoverProfiles.allowedCommands");
      for (const command of templateCommands) {
        if (!allowedCommands.has(command)) throw new Error(`autoDiscoverProfiles cannot add command ${command}`);
      }

      const ownedBeforeDiscovery = [];
      for (const [name, profile] of profiles) {
        if (profile.sessionDir === undefined) continue;
        ownedBeforeDiscovery.push({ name, path: profile.sessionDir });
      }
      // Freeze the validated discovery policy, not the filesystem snapshot. Do
      // not reuse dependencies.realpath: that hook resolves the Pi executable.
      const discoveryOptions = {
        root: discovery.root,
        sessionDirPrefix: discovery.sessionDirPrefix,
        exclude: Array.isArray(discovery.exclude) ? [...discovery.exclude] : discovery.exclude ?? [],
        excludePrefixes: Array.isArray(discovery.excludePrefixes) ? [...discovery.excludePrefixes] : discovery.excludePrefixes ?? ["tmp-"],
        maxProfiles: discovery.maxProfiles ?? 64,
        existingNames: new Set(profiles.keys()),
        existingSessionDirs: ownedBeforeDiscovery,
        ...(dependencies.readdirSync ? { readdirSync: dependencies.readdirSync } : {}),
        ...(dependencies.statSync ? { statSync: dependencies.statSync } : {}),
        ...(dependencies.discoverRealpathSync ? { realpathSync: dependencies.discoverRealpathSync } : {}),
      };
      const sshAgentForwarding = discovery.sshAgentForwarding ?? false;
      refreshProfiles = () => {
        const discovered = discoverWorkspaceProfiles(discoveryOptions);
        const nextProfiles = new Map(profiles);
        const added = [];
        for (const entry of discovered) {
          // Keep existing profile objects, including profiles whose directories
          // disappeared. Running sessions and their history retain ownership.
          if (nextProfiles.has(entry.name)) continue;
          nextProfiles.set(entry.name, {
            cwd: entry.cwd,
            allowSubdirectories: true,
            sessionDir: entry.sessionDir,
            args: templateArgs,
            env: resolvedTemplateEnv,
            sshAgentForwarding,
            allowedCommands: templateCommands,
          });
          added.push(entry.name);
        }
        if (discoveredProfiles.length + added.length > discoveryOptions.maxProfiles) {
          throw new Error(`autoDiscoverProfiles retained profiles would exceed maxProfiles ${discoveryOptions.maxProfiles}`);
        }
        validateProfileDirectories(nextProfiles, sandbox);

        // Reclaim orphan history when its workspace returns. Compute everything
        // before publishing so a failed scan leaves profiles and history intact.
        const defaultProfile = nextProfiles.get("default");
        let extraSessionDirs;
        if (defaultProfile?.sessionDir) {
          const ownedForOrphans = [...nextProfiles].filter(([, profile]) => profile.sessionDir !== undefined)
            .map(([name, profile]) => ({ name, path: profile.sessionDir }));
          extraSessionDirs = discoverOrphanSessionDirs({
            sessionDirPrefix: discoveryOptions.sessionDirPrefix,
            existingSessionDirs: ownedForOrphans,
            ...(dependencies.readdirSync ? { readdirSync: dependencies.readdirSync } : {}),
            ...(dependencies.statSync ? { statSync: dependencies.statSync } : {}),
          }).map((item) => item.sessionDir);
        }
        // Preserve the Map identity used by the supervisor-owned post broker.
        for (const name of added) profiles.set(name, nextProfiles.get(name));
        discoveredProfiles.push(...added);
        if (extraSessionDirs !== undefined &&
            JSON.stringify(extraSessionDirs) !== JSON.stringify(defaultProfile.extraSessionDirs ?? [])) {
          // Active sessions (and in-flight resumes) keep their original history
          // roots even when the catalog hands an orphan directory to a project.
          const updatedDefault = { ...defaultProfile };
          if (extraSessionDirs.length) updatedDefault.extraSessionDirs = extraSessionDirs;
          else delete updatedDefault.extraSessionDirs;
          profiles.set("default", updatedDefault);
        }
      };
      refreshProfiles();
    }
  }

  validateProfileDirectories(profiles, sandbox);

  const limitsRaw = raw.limits === undefined ? {} : assertObject(raw.limits, "piRpcApi.limits");
  assertKnownKeys(limitsRaw, new Set(Object.keys(DEFAULT_LIMITS)), "piRpcApi.limits");
  const limits = {
    maxSessions: integer(limitsRaw.maxSessions, DEFAULT_LIMITS.maxSessions, "limits.maxSessions", 1, 1_000),
    maxSseClients: integer(limitsRaw.maxSseClients, DEFAULT_LIMITS.maxSseClients, "limits.maxSseClients", 1, 1_000),
    maxBodyBytes: integer(limitsRaw.maxBodyBytes, DEFAULT_LIMITS.maxBodyBytes, "limits.maxBodyBytes", 1_024, 16 * 1024 * 1024),
    maxRecordBytes: integer(limitsRaw.maxRecordBytes, DEFAULT_LIMITS.maxRecordBytes, "limits.maxRecordBytes", 1_024, 32 * 1024 * 1024),
    maxEvents: integer(limitsRaw.maxEvents, DEFAULT_LIMITS.maxEvents, "limits.maxEvents", 1, 100_000),
    maxEventBytes: integer(limitsRaw.maxEventBytes, DEFAULT_LIMITS.maxEventBytes, "limits.maxEventBytes", 1_024, 128 * 1024 * 1024),
    maxStderrBytes: integer(limitsRaw.maxStderrBytes, DEFAULT_LIMITS.maxStderrBytes, "limits.maxStderrBytes", 1_024, 16 * 1024 * 1024),
    maxPendingCommands: integer(limitsRaw.maxPendingCommands, DEFAULT_LIMITS.maxPendingCommands, "limits.maxPendingCommands", 1, 10_000),
    maxPendingUi: integer(limitsRaw.maxPendingUi, DEFAULT_LIMITS.maxPendingUi, "limits.maxPendingUi", 1, 10_000),
    commandTimeoutMs: integer(limitsRaw.commandTimeoutMs, DEFAULT_LIMITS.commandTimeoutMs, "limits.commandTimeoutMs", 10, 10 * 60_000),
    idleTimeoutMs: integer(limitsRaw.idleTimeoutMs, DEFAULT_LIMITS.idleTimeoutMs, "limits.idleTimeoutMs", 100, 7 * 24 * 60 * 60_000),
    cleanupIntervalMs: integer(limitsRaw.cleanupIntervalMs, DEFAULT_LIMITS.cleanupIntervalMs, "limits.cleanupIntervalMs", 50, 60 * 60_000),
    sseHeartbeatMs: integer(limitsRaw.sseHeartbeatMs, DEFAULT_LIMITS.sseHeartbeatMs, "limits.sseHeartbeatMs", 100, 60 * 60_000),
    shutdownGraceMs: integer(limitsRaw.shutdownGraceMs, DEFAULT_LIMITS.shutdownGraceMs, "limits.shutdownGraceMs", 10, 60_000),
    killGraceMs: integer(limitsRaw.killGraceMs, DEFAULT_LIMITS.killGraceMs, "limits.killGraceMs", 10, 60_000),
    requestTimeoutMs: integer(limitsRaw.requestTimeoutMs, DEFAULT_LIMITS.requestTimeoutMs, "limits.requestTimeoutMs", 100, 10 * 60_000),
  };

  const host = raw.host ?? "127.0.0.1";
  if (typeof host !== "string" || host.length === 0) throw new Error("piRpcApi.host must be a non-empty string");
  const port = integer(raw.port, 4098, "piRpcApi.port", 0, 65_535);
  const executable = raw.executable ?? "pi";
  if (typeof executable !== "string" || !executable.startsWith("/")) throw new Error("piRpcApi.executable must be an absolute path");
  const allowedOrigins = stringArray(raw.allowedOrigins, [], "piRpcApi.allowedOrigins");
  for (const origin of allowedOrigins) {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) {
      throw new Error(`invalid allowed origin ${origin}`);
    }
  }

  return {
    host,
    port,
    executable,
    sandbox,
    resources: resourcePolicy(raw, sandbox),
    browserEnabled: root.browser?.enable === true,
    recordingEnabled: root.browser?.enable === true && root.browser.recording === true,
    managedBrowserIdleTimeoutMs: validBrowserIdleTimeout(root.browser?.idleTimeoutMs) ? root.browser.idleTimeoutMs : 1_800_000,
    tokens,
    profiles,
    discoveredProfiles,
    refreshProfiles,
    restoreSessions: raw.restoreSessions ?? false,
    retention,
    limits,
    allowedOrigins: new Set(allowedOrigins),
  };
}

class EventRing {
  constructor(maxRecords, maxBytes) {
    this.maxRecords = maxRecords;
    this.maxBytes = maxBytes;
    this.records = [];
    this.bytes = 0;
    this.nextId = 1;
  }

  push(value) {
    const data = JSON.stringify(value);
    const size = Buffer.byteLength(data);
    const record = { id: this.nextId++, data, size };
    this.records.push(record);
    this.bytes += size;
    while (this.records.length > this.maxRecords || this.bytes > this.maxBytes) {
      this.bytes -= this.records.shift().size;
    }
    return record;
  }
}

class ByteRing {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (input.length >= this.maxBytes) {
      this.buffer = input.subarray(input.length - this.maxBytes);
      return;
    }
    const combined = Buffer.concat([this.buffer, input]);
    this.buffer = combined.length > this.maxBytes ? combined.subarray(combined.length - this.maxBytes) : combined;
  }

  text() {
    return this.buffer.toString("utf8");
  }
}

function attachLfJsonReader(stream, maxBytes, onRecord, onError, onOversized) {
  // Scan each incoming byte once. Only fragmented records need storage, and
  // growing it geometrically keeps copying linear even for large snapshots.
  let partial;
  let length = 0;
  let failed = false;
  let discarding = false;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const fail = (message) => {
    if (failed) return;
    failed = true;
    onError(new Error(message));
  };
  stream.on("data", (chunk) => {
    if (failed) return;
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < input.length) {
      const lf = input.indexOf(0x0a, offset);
      const end = lf === -1 ? input.length : lf;
      const start = offset;
      offset = end + 1;
      if (discarding) {
        if (lf === -1) return;
        discarding = false;
        continue;
      }
      const oversized = length + end - start > maxBytes;
      let line = input.subarray(start, Math.min(end, start + maxBytes - length));
      if (partial || (lf === -1 && !oversized)) {
        const needed = length + line.length;
        if (!partial || needed > partial.length) {
          const capacity = Math.min(maxBytes, Math.max(needed, partial ? partial.length * 2 : 4096));
          const next = Buffer.allocUnsafe(capacity);
          partial?.copy(next, 0, 0, length);
          partial = next;
        }
        line.copy(partial, length);
        length = needed;
        if (lf === -1 && !oversized) return;
        line = partial.subarray(0, length);
        partial = undefined;
        length = 0;
      }
      if (oversized) {
        if (!onOversized?.(line)) {
          return fail(lf === -1 ? "Pi RPC stdout unterminated record exceeded maxRecordBytes" : "Pi RPC stdout record exceeded maxRecordBytes");
        }
        discarding = lf === -1;
        continue;
      }
      if (line.at(-1) === 0x0d) line = line.subarray(0, line.length - 1);
      if (line.length === 0) return fail("Pi RPC stdout contained an empty record");
      let value;
      try {
        value = JSON.parse(decoder.decode(line));
      } catch {
        return fail("Pi RPC stdout contained invalid UTF-8 or JSON");
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return fail("Pi RPC stdout record was not a JSON object");
      }
      onRecord(value);
      if (failed) return;
    }
  });
  stream.on("end", () => {
    if (!failed && (length !== 0 || discarding)) fail("Pi RPC stdout ended without an LF delimiter");
  });
  stream.on("error", (error) => fail(`Pi RPC stdout error: ${error.message}`));
}

function safeWrite(stream, object) {
  if (!stream || stream.destroyed || stream.writableEnded) throw new Error("Pi RPC stdin is closed");
  const data = JSON.stringify(object);
  if (data.includes("\n") || data.includes("\r")) {
    // JSON.stringify escapes string newlines, so this only guards exotic monkey-patching.
    throw new Error("unable to frame Pi RPC command");
  }
  stream.write(`${data}\n`);
}

// Keep read-only uploads and writable outputs separate. Scope both to the
// launch identity, never child-reported get_state data, including on resume.
function sandboxStorage(kind, profileName, sessionDir, nativeId) {
  const scope = createHash("sha256").update(JSON.stringify([profileName, sessionDir, nativeId.toLowerCase()])).digest("hex");
  const path = join(realpathSync(tmpdir()), `pi-${kind}s-${scope}`);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error(`sandbox ${kind} storage must be a private, runtime-owned directory`);
  }
  const matches = current => current && current.dev === info.dev && current.ino === info.ino && current.mode === info.mode && current.uid === info.uid;
  return {
    path, matches,
    validate(currentId) {
      if (currentId.toLowerCase() !== nativeId.toLowerCase()) {
        throw new HttpError(409, "conversation_stale", "Restart the changed conversation before transferring files.");
      }
      // Temp cleaners can remove or replace a path while bwrap still has the
      // old directory mounted. Never acknowledge a write to its replacement.
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (!matches(current)) {
        throw new HttpError(503, kind === "upload" ? "upload_unavailable" : "download_unavailable", "File storage changed; restart the session before transferring files.");
      }
    },
  };
}

class Session extends EventEmitter {
  constructor({ id, resources, profileName, profile, resume, resumePath, restoredFrom, privateHistory, name, folder, config, hiddenMcp, browserIdleTimeoutMs, evidence, postBroker, defaultsStore, spawnProcess, signalProcessGroup, now, uuid, diagnose }) {
    super();
    this.id = id;
    this.profileName = profileName;
    this.profile = profile;
    this.resume = resume ?? null;
    this.restoredFrom = restoredFrom;
    this.nativeSessionId = resume ?? id;
    this.subagentProgress = new Map();
    this.name = name ?? null;
    this.folder = folder;
    this.previewName = null;
    this.config = config;
    this.now = now;
    this.uuid = uuid;
    this.signalProcessGroup = signalProcessGroup;
    this.diagnosticSink = diagnose;
    this.createdAt = now();
    this.lastActivityAt = this.createdAt;
    this.status = "running";
    this.exit = null;
    this.pending = new Map();
    this.lateReads = new Map();
    this.pendingUi = new Map();
    this.clients = new Set();
    this.events = new EventRing(config.limits.maxEvents, config.limits.maxEventBytes);
    this.stderr = new ByteRing(config.limits.maxStderrBytes);
    this.stopping = null;
    this.conversationLocked = false;
    this.conversationReplacing = false;
    this.uncertainWrite = false;
    this.agentBusy = false;
    this.settledEventId = null;
    this.autoMode = null;
    this.fastMode = null;
    this.defaultModel = null;
    this.autoModeChanging = false;
    this.agentReady = false;
    this.agentCompacting = false;
    this.agentQueued = false;
    this.lastCompaction = null;
    this.compactRpc = null;
    this.promptRpc = null;
    this.truncated = false;
    this.revision = 0;

    const args = ["--mode", "rpc"];
    if (profile.sessionDir) args.push("--session-dir", profile.sessionDir);
    if (resume) args.push("--session", privateHistory ? join(profile.sessionDir, basename(resumePath)) : resumePath);
    else args.push("--session-id", this.nativeSessionId);
    if (name) args.push("--name", name);
    args.push(...profile.args);
    let sandbox = config.sandbox;
    if (sandbox.enable) {
      if (!privateHistory || privateHistory.id !== this.nativeSessionId) throw new Error("missing private session storage");
      this.taskProfile = { cwd: profile.cwd, sessionDir: privateHistory.tasks };
      this.uploads = sandboxStorage("upload", profileName, profile.sessionDir, this.nativeSessionId);
      this.outputs = sandboxStorage("output", profileName, profile.sessionDir, this.nativeSessionId);
      sandbox = { ...sandbox, readOnlyPaths: [...sandbox.readOnlyPaths, this.uploads.path] };
    }
    const browserRpcFd = config.browserEnabled ? 3 : undefined;
    const postRpcFd = postBroker ? 5 : undefined;
    const defaultsRpcFd = config.sandbox.enable ? 6 : undefined;
    this.defaultsAuthority = defaultsRpcFd === 6 ? createDefaultsAuthority({ now }) : null;
    // Child RPC output is untrusted: get_state may update display state, but it
    // must never change the identity authorized for the messaging channel.
    const postSessionId = resume ?? id;
    const catalog = sandbox.enable && profile.env.PI_OFFLINE === undefined && !args.includes("--offline")
      ? config.publicCatalog?.seed() : undefined;
    this.resources = resources;
    const env = { ...SAFE_CHILD_ENV, ...profile.env, ...resources?.environment(), PI_AGENTBOX_RPC: "1" };
    delete env.PI_RPC_FRESH_SESSION_ID;
    delete env.PI_RPC_PRIVATE_HISTORY;
    if (privateHistory) {
      env.PI_RPC_PRIVATE_HISTORY = "1";
      if (!resume) env.PI_RPC_FRESH_SESSION_ID = id;
    }
    delete env[PROJECT_MCP_ENV];
    if (hiddenMcp.length) env[PROJECT_MCP_ENV] = JSON.stringify(hiddenMcp);
    this.evidence = evidence;
    delete env.PI_RPC_BROWSER_EVIDENCE;
    if (evidence) env.PI_RPC_BROWSER_EVIDENCE = id;
    delete env.PI_BROWSER_RPC_FD;
    delete env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS;
    delete env.PI_POST_BROKER_FD;
    delete env.PI_POST_BROKER_SOCKET;
    delete env.PI_DEFAULTS_RPC_FD;
    delete env.PI_RPC_CODEX_AUTH_SOCKET;
    if (browserRpcFd === 3) {
      env.PI_BROWSER_RPC_FD = "3";
      if (browserIdleTimeoutMs !== null) env.PI_RPC_BROWSER_IDLE_TIMEOUT_MS = String(browserIdleTimeoutMs);
    }
    if (postRpcFd === 5) env.PI_POST_BROKER_FD = "5";
    // Queue offline peer messages for the next turn instead of waking Pi.
    if (restoredFrom) env.PI_POST_RESUME = "stage";
    if (defaultsRpcFd === 6) env.PI_DEFAULTS_RPC_FD = "6";
    let launch;
    this.child = spawnWithSessionCaches(sandbox, cacheMounts => {
      launch = buildSandboxLaunch({ sandbox, profile, history: privateHistory, outputDir: this.outputs?.path, executable: config.executable, args, browserRpcFd, postRpcFd, defaultsRpcFd, seedCatalog: Boolean(catalog) }, { cacheMounts });
      const options = {
        cwd: profile.cwd,
        env,
        stdio: defaultsRpcFd === 6
          ? ["pipe", "pipe", "pipe", browserRpcFd === 3 ? "pipe" : "ignore", launch.argumentData ? "pipe" : "ignore", postRpcFd === 5 ? "pipe" : "ignore", "pipe", ...(catalog ? ["pipe"] : [])]
          : launch.argumentData
            ? ["pipe", "pipe", "pipe", browserRpcFd === 3 ? "pipe" : "ignore", "pipe"]
            : browserRpcFd === 3 ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      };
      return resources ? resources.spawn(spawnProcess, launch, options) : spawnProcess(launch.executable, launch.args, options);
    });
    if (resources) this.once("exit", () => {
      resources.request({ action: "release", group: resources.group }).catch(() => {});
    });

    this.browserChannel = browserRpcFd === 3 && this.child.stdio?.[3]
      ? createBrowserClient(this.child.stdio[3], { receiveEvidence: evidence && (record => {
        if (this.stopping || this.exit || this.nativeSessionId !== id || !config.recordingEnabled) throw new Error();
        return evidence.receive(record);
      }) }) : null;
    this.browserPending = 0;
    if (postRpcFd === 5) {
      if (!this.child.stdio?.[5]) {
        this.child.kill("SIGKILL");
        throw new Error("Pi messaging broker channel is unavailable");
      }
      this.detachPost = postBroker.attach(this.child.stdio[5], () => ({
        sessionId: postSessionId, rootSessionId: postSessionId,
        cwd: this.profile.cwd, sessionDir: this.profile.sessionDir,
        name: this.previewName ?? this.name ?? undefined,
        live: this.exit === null && !this.stopping && this.status !== "failed",
      }));
    }

    if (defaultsRpcFd === 6) {
      if (!this.child.stdio?.[6]) {
        this.child.kill("SIGKILL");
        throw new Error("Pi defaults bridge is unavailable");
      }
      this.defaultsChannel = serveDefaultsChannel(this.child.stdio[6], async ({ operation, args }) => {
        if (this.status !== "running" || (operation !== "read" && this.conversationLocked)) throw new Error("Defaults unavailable");
        const store = await defaultsStore();
        if (this.status !== "running" || this.child.stdio[6].destroyed || (operation !== "read" && this.conversationLocked)) throw new Error("Defaults unavailable");
        if (operation !== "read") {
          // SDK initialization may have yielded while the user cancelled or
          // replaced the command. Consume its still-live grant only at commit.
          this.defaultsAuthority.consume(operation, args);
          await store[operation](...args);
        }
        return projectDefaults(store.read());
      });
    }

    this.child.stderr.on("data", (chunk) => {
      this.lastActivityAt = this.now();
      this.stderr.push(chunk);
    });
    this.child.stderr.on("error", () => {});
    attachLfJsonReader(
      this.child.stdout,
      config.limits.maxRecordBytes,
      (record) => this.onRecord(record),
      (error) => this.protocolFailure(error),
      (prefix) => this.oversizedRead(prefix),
    );
    this.child.once("error", (error) => this.onExit(null, null, error));
    this.child.once("exit", (code, signal) => this.onExit(code, signal, null));
    if (launch.argumentData) {
      // Bubblewrap consumes and closes this pipe before executing bootstrap.
      // EPIPE is expected if it fails to start; child error/exit handles that.
      this.child.stdio[4].on("error", () => {});
      this.child.stdio[4].end(launch.argumentData);
    }
    if (catalog) {
      // Bubblewrap consumes fd 7 before exec; never accept updates from Pi.
      this.child.stdio[7].on("error", () => {});
      this.child.stdio[7].end(catalog);
    }
    this.publish({ type: "supervisor", event: "session_started", sessionId: id });
    this.diagnose("session_started");
  }

  diagnose(event, fields = {}) {
    // The journal applies a strict allowlist; never pass complete protocol records.
    this.diagnosticSink(event, { ...fields, sessionId: this.id, nativeSessionId: this.nativeSessionId });
  }

  metadata(includeStderr = false) {
    const result = {
      id: this.id,
      profile: this.profileName,
      cwd: this.profile.cwd,
      name: this.name?.trim() || this.previewName,
      nativeSessionId: this.nativeSessionId,
      ...(this.restoredFrom && { restoredFrom: this.restoredFrom }),
      ...(this.resources && { resourcePreset: this.resources.name }),
      ...(this.folder === undefined ? {} : { folder: this.folder }),
      conversationReplacing: this.conversationReplacing,
      ...(this.evidence ? { verificationEvidence: 1 } : {}),
      compactAllowed: this.profile.allowedCommands.has("compact"),
      contextWindowAllowed: this.profile.allowedCommands.has("set_context_window"),
      latestEventId: this.events.nextId - 1,
      settledEventId: this.settledEventId,
      autoMode: this.autoMode,
      fastMode: this.fastMode,
      defaultModel: this.defaultModel,
      status: this.status,
      activity: this.status !== "running" ? this.status
        : [...this.pendingUi.values()].some(({ request }) => ["confirm", "select"].includes(request.method)) ? "waiting_action"
        : this.pendingUi.size ? "waiting_reply"
        : this.agentBusy || this.agentCompacting || this.compactRpc?.status === "pending" || this.promptRpc?.status === "pending" ? "running"
        : !this.agentReady ? "starting" : "idle",
      createdAt: new Date(this.createdAt).toISOString(),
      lastActivityAt: new Date(this.lastActivityAt).toISOString(),
      pendingUi: [...this.pendingUi.values()].map((entry) => entry.request),
      exit: this.exit,
    };
    if (includeStderr) {
      result.stderr = this.stderr.text();
      result.lastCompaction = this.lastCompaction;
      result.truncated = this.truncated;
      result.promptPending = this.promptRpc?.status === "pending";
      if (this.promptRpc?.nativeId === this.nativeSessionId && /^prompt-[a-f0-9]{32}$/.test(this.promptRpc.key)) {
        const { key: id, status, error } = this.promptRpc;
        result.promptRpc = { id, status, ...(error ? { error } : {}) };
      }
      result.compacting = this.agentCompacting || this.compactRpc?.status === "pending";
      if (this.compactRpc && /^compact-[a-f0-9]{32}$/.test(this.compactRpc.key)) {
        const { key: id, status, error } = this.compactRpc;
        result.compactRpc = { id, status, ...(status === "failed" && error ? { error } : {}) };
      }
    }
    return result;
  }

  touch() {
    this.lastActivityAt = this.now();
  }

  publish(value) {
    this.touch();
    const event = this.events.push(value);
    // Persist the last completion beyond ring eviction and short runs between
    // sidebar polls. Ordinary reads/notifications are not completions.
    if (value.type === "agent_settled") this.settledEventId = event.id;
    for (const client of this.clients) {
      this.writeSse(client, `id: ${event.id}\nevent: pi\ndata: ${event.data}\n\n`);
    }
    return event;
  }

  writeSse(client, data) {
    // write(false) means buffered, not disconnected. Allow ordinary backpressure
    // but bound each slow client's queue to one replay window plus one record.
    if (client.destroyed || client.writableEnded || client.writableLength + Buffer.byteLength(data) > this.config.limits.maxEventBytes + this.config.limits.maxRecordBytes) {
      client.destroy();
      return false;
    }
    client.write(data);
    return true;
  }

  oversizedRead(prefix) {
    // Pi 0.84 serializes response metadata before data. Drain an oversized read
    // without buffering its payload or killing an otherwise healthy agent.
    const text = prefix.toString("utf8");
    const end = text.indexOf(',"data":');
    if (end === -1) return false;
    let header;
    try { header = JSON.parse(`${text.slice(0, end)}}`); } catch { return false; }
    const key = String(header.id), pending = this.pending.get(key);
    if (header.type !== "response" || header.success !== true || !READ_COMMANDS.has(header.command) || (pending?.command ?? this.lateReads.get(key)) !== header.command) return false;
    this.lateReads.delete(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(key);
      pending.reject(new HttpError(413, "snapshot_too_large", "Pi history exceeds this runtime's record limit. The agent is still running; end this session and start a new one, or ask the administrator to raise maxRecordBytes."));
    }
    return true;
  }

  onRecord(record) {
    if (!this.agentReady) {
      this.agentReady = true;
      this.diagnose("session_first_output", { startupMs: this.now() - this.createdAt });
    }
    if (record.type === "tool_execution_end" && record.result?.details?.evidence !== undefined) {
      if (this.nativeSessionId !== this.id || !this.evidence?.confirm(record)) delete record.result.details.evidence;
    }
    if (["agent_start", "agent_end", "agent_settled", "auto_retry_start", "auto_retry_end", "compaction_start", "compaction_end", "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished"].includes(record.type)) {
      this.diagnose(record.type, {
        attempt: record.attempt, maxAttempts: record.maxAttempts, delayMs: record.delayMs,
        success: record.type === "compaction_end" ? typeof record.result?.summary === "string" : record.success,
        aborted: record.aborted, willRetry: record.willRetry,
        reason: record.reason, error: record.errorMessage ?? record.finalError,
      });
    }
    if (record.type === "message_end" && record.message?.role === "assistant"
      && ["error", "aborted"].includes(record.message.stopReason)) {
      this.diagnose("assistant_error", { error: record.message.errorMessage,
        aborted: record.message.stopReason === "aborted", hadError: Boolean(record.message.errorMessage) });
    }
    if (record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "agentbox-auto") {
      this.autoMode = null;
      try {
        const value = JSON.parse(record.statusText);
        if (value && typeof value.available === "boolean" && typeof value.enabled === "boolean"
          && (!value.enabled || value.available) && (Object.keys(value).length === 2
            || (Object.keys(value).length === 3 && value.review === true && value.available && !value.enabled))) this.autoMode = value;
      } catch { /* Unknown or malformed extension status cannot enable the toggle. */ }
    }
    if (record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "agentbox-fast") {
      this.fastMode = null;
      try {
        const value = JSON.parse(record.statusText);
        if (value && typeof value.available === "boolean" && typeof value.enabled === "boolean"
          && Object.keys(value).length === 2 && (!value.enabled || value.available)) this.fastMode = value;
      } catch { /* Never infer paid mode from malformed or missing extension status. */ }
    }
    if (record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "agentbox-default-model") {
      this.defaultModel = null;
      try {
        const value = JSON.parse(record.statusText);
        if (value?.scope === "global" && (value.model === null || (typeof value.model?.provider === "string" && typeof value.model?.id === "string"))) {
          this.defaultModel = { scope: "global", model: value.model === null ? null : { provider: value.model.provider, id: value.model.id } };
          if (value.thinkingLevel === null || ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value.thinkingLevel)) {
            this.defaultModel.thinkingLevel = value.thinkingLevel;
          }
          if (typeof value.auto === "boolean") this.defaultModel.auto = value.auto;
        }
      } catch { /* Missing or malformed status is unknown, not unset. */ }
    }
    if (record.type !== "response") this.revision++;
    if (["agent_start", "auto_retry_start", "auto_compaction_start"].includes(record.type)) this.agentBusy = true;
    if (record.type === "agent_settled") this.agentBusy = false;
    // Pi may omit an unsuccessful recovery attempt from get_messages. Keep
    // the stop reason until a subsequent response supersedes it, even on SSE reset.
    if (record.type === "message_end" && record.message?.role === "assistant") {
      this.truncated = record.message.stopReason === "length";
      if (this.truncated) this.diagnose("assistant_error", { hadError: true, error: "Output token limit reached" });
    }
    if (record.type === "compaction_start") {
      this.agentCompacting = true;
      this.lastCompaction = null;
    }
    if (record.type === "compaction_end") {
      this.agentCompacting = false;
      this.lastCompaction = record.aborted === true ? "aborted"
        : typeof record.result?.summary === "string" ? "succeeded"
        : typeof record.errorMessage === "string" ? "failed" : null;
      if (record.reason === "manual" && this.compactRpc?.status === "pending") this.compactRpc.aborted = record.aborted === true;
    }
    if (record.type === "response" && record.command === "get_state" && record.success && record.data) {
      if (typeof record.data.sessionName === "string") this.name = record.data.sessionName;
      if (NATIVE_SESSION_ID_RE.test(record.data.sessionId ?? "") && record.data.sessionId !== this.nativeSessionId) {
        if (this.evidence) {
          this.evidence.dispose();
          this.browserChannel?.close();
        }
        // Sandboxed mount ownership must never follow an ID reported by Pi.
        if (!this.taskProfile) this.nativeSessionId = record.data.sessionId;
        this.truncated = false;
      }
      if (Number.isSafeInteger(record.data.pendingMessageCount)) this.agentQueued = record.data.pendingMessageCount > 0;
    }
    if (record.type === "queue_update") this.agentQueued = Boolean(record.steering?.length || record.followUp?.length);
    if (record.type === "response" && record.command === "get_messages" && record.success && Array.isArray(record.data?.messages)) {
      // Keep an established first-message preview across compacted snapshots.
      this.previewName ||= messageTitle(record.data.messages) || null;
    }
    if (["message_start", "message_end"].includes(record.type) && !this.previewName) {
      this.previewName = messageTitle([record.message]) || null;
    }
    // Retain bounded progress, but authorize it only against a current get_entries
    // task call and the native identity at the time the update was received.
    if (record.type === "tool_execution_update" && record.toolName === "task" && typeof record.toolCallId === "string") {
      const ids = taskIds(record.partialResult?.details).slice(0, 256);
      this.subagentProgress.delete(record.toolCallId);
      this.subagentProgress.set(record.toolCallId, { nativeSessionId: this.nativeSessionId, taskIds: ids });
      if (this.subagentProgress.size > 256) this.subagentProgress.delete(this.subagentProgress.keys().next().value);
    }
    let approvalOwner;
    if (record.type === "extension_ui_request" && record.method === "select" && typeof record.title === "string" && record.title.startsWith("Pi child approval ")) {
      const newline = record.title.indexOf("\n");
      try {
        const owner = JSON.parse(record.title.slice("Pi child approval ".length, newline));
        if (newline > 0 && owner.version === 1 && ["toolCallId", "taskId", "role", "requestId"].every((key) => typeof owner[key] === "string" && owner[key].length > 0 && owner[key].length <= 256 && !/[\x00-\x1f\x7f]/.test(owner[key]))) {
          approvalOwner = owner;
          record = { ...record, title: `Approve subagent ${owner.role}?`, message: `${owner.taskId}\n${record.title.slice(newline + 1)}` };
        }
      } catch { /* Other extension dialogs remain unchanged. Metadata never grants permission. */ }
    }
    if (["tool_execution_update", "tool_execution_end"].includes(record.type)) {
      const jobs = record.partialResult?.details?.jobs;
      for (const [id, entry] of this.pendingUi) {
        const owner = entry.approvalOwner;
        if (!owner || owner.toolCallId !== record.toolCallId) continue;
        if (record.type !== "tool_execution_end" && !(Array.isArray(jobs) && jobs.some((job) => job?.taskId === owner.taskId && job.approvalClosed === owner.requestId))) continue;
        clearTimeout(entry.timer);
        this.pendingUi.delete(id);
        this.publish({ type: "supervisor", event: "extension_ui_expired", id });
      }
    }
    if (record.type === "extension_ui_request") record = this.defaultsAuthority?.prepareUi(record) ?? record;
    // Snapshot responses already travel over HTTP. Replaying them over SSE
    // doubles transcripts and can evict the cursor used to request the snapshot.
    if (record.type !== "response" || !READ_COMMANDS.has(record.command)) this.publish(record);
    if (record.type === "extension_ui_request" && DIALOG_METHODS.has(record.method)) {
      if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 256) {
        return this.protocolFailure(new Error("Pi emitted an invalid extension UI request id"));
      }
      if (this.pendingUi.size >= this.config.limits.maxPendingUi) {
        return this.protocolFailure(new Error("Pi exceeded maxPendingUi"));
      }
      if (this.pendingUi.has(record.id)) {
        return this.protocolFailure(new Error("Pi reused a pending extension UI request id"));
      }
      let timer = null;
      if (Number.isSafeInteger(record.timeout) && record.timeout > 0) {
        timer = setTimeout(() => {
          if (!this.pendingUi.delete(record.id)) return;
          this.publish({ type: "supervisor", event: "extension_ui_expired", id: record.id });
        }, record.timeout);
        timer.unref?.();
      }
      this.pendingUi.set(record.id, { request: record, timer, approvalOwner });
    }
    if (record.type !== "response" || !("id" in record)) return;
    const key = String(record.id);
    const pending = this.pending.get(key);
    const compactRpc = this.compactRpc?.status === "pending" && this.compactRpc.key === key ? this.compactRpc : null;
    const promptRpc = this.promptRpc?.status === "pending" && this.promptRpc.key === key ? this.promptRpc : null;
    if (!pending && !compactRpc && !promptRpc) {
      if (this.lateReads.get(key) === record.command) this.lateReads.delete(key);
      return;
    }
    if (record.command !== (pending?.command ?? (promptRpc ? "prompt" : "compact"))) {
      return this.protocolFailure(new Error("Pi RPC response command did not match its request"));
    }
    if (promptRpc) {
      if (typeof record.success !== "boolean") return this.protocolFailure(new Error("Invalid Pi prompt acknowledgment"));
      promptRpc.status = record.success ? "accepted" : "failed";
      if (!record.success && typeof record.error === "string") promptRpc.error = record.error.slice(0, 500);
    }
    if (compactRpc) {
      compactRpc.status = record.success === true ? "succeeded" : compactRpc.aborted ? "aborted" : "failed";
      this.lastCompaction = compactRpc.status;
      // Session detail is already protected by sessions:read like the SSE
      // stream that carries the same error. Do not copy it into diagnostics.
      if (compactRpc.status === "failed" && typeof record.error === "string") compactRpc.error = record.error.slice(0, 500);
    }
    if (!pending) return;
    this.pending.delete(key);
    clearTimeout(pending.timer);
    if (pending.command === "prompt" && record.success !== true) this.defaultsAuthority?.clear();
    const response = { ...record };
    if (pending.generated) delete response.id;
    pending.resolve(response);
  }

  protocolFailure(error) {
    if (this.status === "exited") return;
    this.browserChannel?.close();
    this.defaultsChannel?.close();
    this.defaultsAuthority?.clear();
    this.detachPost?.();
    this.status = "failed";
    this.diagnose("protocol_error", { hadError: true });
    this.publish({ type: "supervisor", event: "protocol_error", error: error.message });
    this.signal("SIGKILL");
  }

  signal(signal) {
    if (process.platform !== "win32" && Number.isSafeInteger(this.child.pid) && this.child.pid > 0) {
      try {
        this.signalProcessGroup(this.child.pid, signal);
        return;
      } catch {}
    }
    this.child.kill(signal);
  }

  onExit(code, signal, error) {
    if (this.exit) return;
    this.browserChannel?.close();
    this.defaultsChannel?.close();
    this.defaultsAuthority?.clear();
    this.detachPost?.();
    this.status = this.status === "failed" || error || (code !== 0 && code !== null) ? "failed" : "exited";
    this.exit = { code, signal, error: error?.message ?? null };
    this.diagnose("child_exit", { code, signal, hadError: Boolean(error) });
    this.publish({ type: "supervisor", event: this.conversationReplacing ? "conversation_source_exited" : "child_exit", ...this.exit });
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new HttpError(502, "pi_exited", "Pi RPC process exited before responding"));
    }
    this.pending.clear();
    this.lateReads.clear();
    if (this.compactRpc?.status === "pending") this.compactRpc.status = "unknown";
    if (this.promptRpc?.status === "pending") this.promptRpc.status = "unknown";
    for (const entry of this.pendingUi.values()) clearTimeout(entry.timer);
    this.pendingUi.clear();
    for (const client of this.clients) client.end();
    this.clients.clear();
    this.emit("exit");
  }

  sendCommand(command, conversationRead = false) {
    const restoring = conversationRead === RESTORE_SETTINGS && this.conversationLocked && (RESTORE_COMMANDS.has(command?.type)
      || (command?.type === "prompt" && this.profile.allowedCommands.has("prompt") && RESTORE_MODE_PROMPTS.has(command.message)));
    if (this.status !== "running") throw new HttpError(409, "session_not_running", "session is not running");
    if (this.conversationLocked && !restoring && !(conversationRead === true && READ_COMMANDS.has(command?.type))) {
      throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
    }
    if (!command || typeof command !== "object" || Array.isArray(command)) {
      throw new HttpError(400, "invalid_command", "RPC command must be a JSON object");
    }
    if (typeof command.type !== "string") throw new HttpError(400, "invalid_command", "RPC command type is required");
    if (HARD_FORBIDDEN_COMMANDS.has(command.type) || (!restoring && !this.profile.allowedCommands.has(command.type))) {
      throw new HttpError(403, "command_forbidden", `RPC command ${command.type} is forbidden`);
    }
    if (this.promptRpc?.status === "pending" && ["prompt", "compact"].includes(command.type)) {
      throw new HttpError(409, "prompt_pending", "Wait for Pi to acknowledge the previous prompt.");
    }
    if ((this.compactRpc?.status === "pending" && !READ_COMMANDS.has(command.type) && command.type !== "abort")
      || (command.type === "compact" && (this.agentBusy || this.agentCompacting || this.agentQueued || this.pendingUi.size
        || this.uncertainWrite || [...this.pending.values()].some(({ command }) => !READ_COMMANDS.has(command))))) {
      throw new HttpError(409, "compaction_busy", "Wait for Pi to finish its current work before compacting.");
    }
    if (this.pending.size >= this.config.limits.maxPendingCommands) {
      throw new HttpError(429, "too_many_commands", "too many RPC commands are pending");
    }
    if (READ_COMMANDS.has(command.type) && this.pending.size + this.lateReads.size >= this.config.limits.maxPendingCommands) {
      throw new HttpError(429, "too_many_commands", "waiting for outstanding Pi read responses");
    }
    if (command.id !== undefined && !["string", "number"].includes(typeof command.id)) {
      throw new HttpError(400, "invalid_command", "RPC command id must be a string or number");
    }
    const generated = command.id === undefined;
    const id = generated ? `runtime-${this.uuid()}` : command.id;
    const key = String(id);
    if (this.pending.has(key) || this.lateReads.has(key) || (this.compactRpc?.status === "pending" && this.compactRpc.key === key)
      || (this.promptRpc?.status === "pending" && this.promptRpc.key === key)) {
      throw new HttpError(409, "duplicate_command_id", "RPC command id is already pending");
    }
    const forwarded = generated ? { ...command, id } : command;
    if (["abort", "abort_retry", "set_auto_retry"].includes(command.type)) {
      this.diagnose("command_requested", { command: command.type, enabled: command.enabled });
    }
    if (command.type === "prompt") this.defaultsAuthority?.command(command.message);
    else if (!READ_COMMANDS.has(command.type)) this.defaultsAuthority?.clear();
    this.touch();
    // Pi acknowledges prompts only after preflight (which may compact). Retain
    // only one correlation, not the prompt or attachments, past the HTTP deadline.
    if (command.type === "prompt") {
      this.promptRpc = { key, status: "pending", nativeId: this.nativeSessionId };
    }
    if (command.type === "compact") {
      this.lastCompaction = null;
      this.compactRpc = { key, status: "pending" };
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.diagnose("command_timeout");
        if (command.type === "prompt") this.defaultsAuthority?.clear();
        this.pending.delete(key);
        if (READ_COMMANDS.has(command.type)) this.lateReads.set(key, command.type);
        else if (!["compact", "prompt"].includes(command.type)) this.uncertainWrite = true;
        reject(new HttpError(504, "pi_timeout", "Pi RPC command timed out"));
      }, this.config.limits.commandTimeoutMs);
      timer.unref?.();
      this.pending.set(key, { resolve, reject, timer, generated, command: command.type });
      try {
        safeWrite(this.child.stdin, forwarded);
      } catch (error) {
        if (command.type === "prompt") this.defaultsAuthority?.clear();
        if (!READ_COMMANDS.has(command.type)) this.uncertainWrite = true;
        if (command.type === "compact") this.compactRpc.status = "unknown";
        if (command.type === "prompt") this.promptRpc.status = "unknown";
        clearTimeout(timer);
        this.pending.delete(key);
        reject(new HttpError(502, "pi_unavailable", error.message));
      }
    });
  }

  respondUi(body) {
    if (this.conversationLocked) throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
    if (this.status !== "running") throw new HttpError(409, "session_not_running", "session is not running");
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.id !== "string") {
      throw new HttpError(400, "invalid_ui_response", "extension UI response id is required");
    }
    const entry = this.pendingUi.get(body.id);
    if (!entry) throw new HttpError(404, "ui_request_not_found", "pending extension UI request not found");
    const request = entry.request;
    if (Object.keys(body).some((key) => !["id", "cancelled", "confirmed", "value"].includes(key))) {
      throw new HttpError(400, "invalid_ui_response", "extension UI response contains an unknown field");
    }
    const response = { type: "extension_ui_response", id: body.id };
    if (body.cancelled === true && body.confirmed === undefined && body.value === undefined) {
      response.cancelled = true;
    } else if (request.method === "confirm" && typeof body.confirmed === "boolean" && body.cancelled === undefined && body.value === undefined) {
      response.confirmed = body.confirmed;
    } else if (["editor", "input", "select"].includes(request.method) && typeof body.value === "string" && body.cancelled === undefined && body.confirmed === undefined) {
      if (request.method === "select" && (!Array.isArray(request.options) || !request.options.includes(body.value))) {
        throw new HttpError(400, "invalid_ui_response", "select response must match an offered option");
      }
      response.value = body.value;
    } else {
      throw new HttpError(400, "invalid_ui_response", `invalid response for ${request.method} dialog`);
    }
    this.defaultsAuthority?.confirm(request, response);
    safeWrite(this.child.stdin, response);
    clearTimeout(entry.timer);
    this.pendingUi.delete(body.id);
    this.publish({ type: "supervisor", event: "extension_ui_resolved", id: body.id });
  }

  addSseClient(response, afterId) {
    if (this.clients.size >= this.config.limits.maxSseClients) {
      throw new HttpError(429, "too_many_streams", "too many event streams are open for this session");
    }
    // Some browser/proxy paths buffer header-only responses until body data arrives.
    if (!this.writeSse(response, ": connected\n\n")) return;
    const oldest = this.events.records[0]?.id ?? this.events.nextId;
    if (afterId < oldest - 1 || afterId > this.events.nextId - 1) {
      if (!this.writeSse(response, `event: reset\ndata: ${JSON.stringify({ oldestEventId: oldest })}\n\n`)) return;
    }
    for (const event of this.events.records) {
      if (event.id > afterId && !this.writeSse(response, `id: ${event.id}\nevent: pi\ndata: ${event.data}\n\n`)) return;
    }
    if (this.status !== "running") {
      response.end();
      return;
    }
    this.clients.add(response);
    this.touch();
    const heartbeat = setInterval(() => {
      this.writeSse(response, ": keepalive\n\n");
    }, this.config.limits.sseHeartbeatMs);
    heartbeat.unref?.();
    const remove = () => {
      clearInterval(heartbeat);
      this.clients.delete(response);
      this.touch();
    };
    response.once("close", remove);
    response.once("finish", remove);
    response.once("error", remove);
  }

  stop(reason = "unknown") {
    if (this.stopping) return this.stopping;
    if (!this.exit) this.diagnose("stop_requested", { reason });
    this.stopping = new Promise((resolve) => {
      if (this.exit) return resolve();
      this.status = "stopping";
      this.emit("stopping");
      this.browserChannel?.close();
      this.defaultsChannel?.close();
      this.defaultsAuthority?.clear();
      try {
        safeWrite(this.child.stdin, { type: "abort" });
        this.child.stdin.end();
      } catch {}
      const termTimer = setTimeout(() => this.signal("SIGTERM"), this.config.limits.shutdownGraceMs);
      const killTimer = setTimeout(() => this.signal("SIGKILL"), this.config.limits.shutdownGraceMs + this.config.limits.killGraceMs);
      const doneTimer = setTimeout(resolve, this.config.limits.shutdownGraceMs + this.config.limits.killGraceMs + 1_000);
      this.once("exit", () => {
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        clearTimeout(doneTimer);
        resolve();
      });
    });
    return this.stopping;
  }
}

function securityHeaders(response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
}

function json(response, status, body) {
  const encoded = JSON.stringify(body);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", Buffer.byteLength(encoded));
  response.end(encoded);
}

async function readJson(request, maxBytes) {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json");
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, "body_too_large", "request body is too large");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "body_too_large", "request body is too large");
    chunks.push(chunk);
  }
  if (size === 0) throw new HttpError(400, "invalid_json", "request body is required");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "request body is not valid JSON");
  }
}

function authenticate(request, config, requiredScope) {
  const header = request.headers.authorization;
  const match = typeof header === "string" ? /^Bearer ([^\s]+)$/.exec(header) : null;
  const candidate = match?.[1] ?? "";
  const digest = createHash("sha256").update(candidate, "utf8").digest();
  let matched = null;
  for (const token of config.tokens) {
    if (timingSafeEqual(digest, token.digest)) matched = token;
  }
  if (!match || !matched) throw new HttpError(401, "unauthorized", "valid bearer token required");
  if (!matched.scopes.has("*") && !matched.scopes.has(requiredScope)) {
    throw new HttpError(403, "insufficient_scope", `scope ${requiredScope} is required`);
  }
  return matched;
}

function parseAfterId(request, url) {
  const raw = request.headers["last-event-id"] ?? url.searchParams.get("after") ?? "0";
  if (Array.isArray(raw) || !/^\d+$/.test(raw)) throw new HttpError(400, "invalid_event_id", "event cursor must be a non-negative integer");
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new HttpError(400, "invalid_event_id", "event cursor is too large");
  return value;
}

// Browser HTTP is an explicit, narrow API, not a generic bridge proxy. These
// validators are intentionally independent of transcript/tool metadata.
const browserObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const browserId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const browserIdentity = (value) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
const browserRef = (value) => typeof value === "string" && /^@e[1-9][0-9]{0,8}$/.test(value);
const browserTime = (value) => Number.isSafeInteger(value) && value >= 0;
const validBrowserIdleTimeout = (ms) => Number.isInteger(ms) && (ms === 0 || (ms >= 10_000 && ms <= 3_600_000));
const validBrowserSettings = (body) => browserObject(body) && Object.keys(body).length === 1 && Object.hasOwn(body, "idleTimeoutMs")
  && (body.idleTimeoutMs === null || validBrowserIdleTimeout(body.idleTimeoutMs));

function loadBrowserIdleTimeout(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const buffer = Buffer.alloc(129);
    const size = readSync(fd, buffer);
    if (size === buffer.length) throw new Error("settings file too large");
    const body = JSON.parse(buffer.toString("utf8", 0, size));
    if (!validBrowserSettings(body)) throw new Error("invalid browser settings");
    return body.idleTimeoutMs;
  } catch (error) {
    if (error.code !== "ENOENT") process.stderr.write("pi-rpc-runtime: invalid or unreadable browser settings; using managed default\n");
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function storeBrowserIdleTimeout(path, idleTimeoutMs) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(dir, ".rpc-browser-"));
  try {
    const file = join(temp, "settings.json");
    await writeFile(file, JSON.stringify({ idleTimeoutMs }) + "\n", { mode: 0o600, flag: "wx" });
    await rename(file, path);
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

const browserTabId = (id) => typeof id === "string" && /^t[1-9][0-9]{0,9}$/.test(id);
function browserRequest(body) {
  const invalid = () => { throw new HttpError(400, "invalid_browser_request", "Invalid browser request"); };
  if (!browserObject(body) || !["acquire", "renew", "release", "input"].includes(body.operation) || !browserId(body.browserSessionId)) invalid();
  const fields = ["operation", "browserSessionId"];
  if (Object.hasOwn(body, "identity")) {
    fields.push("identity");
    if (body.identity !== "" && !browserIdentity(body.identity)) invalid();
  }
  if (body.operation !== "acquire") {
    fields.push("leaseId");
    if (!browserId(body.leaseId)) invalid();
  }
  if (body.operation === "input") {
    fields.push("frameId", "request");
    if (!browserId(body.frameId) || !browserObject(body.request)) invalid();
    const p = body.request;
    const actions = { tab_new: [], tab_switch: ["tabId"], tab_close: ["tabId"], open: ["url"], click: ["ref"], fill: ["ref", "text"], pointer: ["x", "y"], wheel: ["x", "y", "deltaX", "deltaY"], resize: ["width", "height"], type: ["text"], press: ["key"], scroll: ["direction", "amount"], back: [], forward: [], reload: [] };
    if (typeof p.action !== "string" || !Object.hasOwn(actions, p.action) || Object.keys(p).some((key) => key !== "action" && !actions[p.action].includes(key))) invalid();
    if (["tab_switch", "tab_close"].includes(p.action) && !browserTabId(p.tabId)) invalid();
    if (["click", "fill"].includes(p.action) && !browserRef(p.ref)) invalid();
    if (p.action === "fill" && (typeof p.text !== "string" || p.text.length > 10000 || p.text.includes("\0"))) invalid();
    if (["pointer", "wheel"].includes(p.action) && (!Number.isInteger(p.x) || p.x < 0 || p.x >= 2560 || !Number.isInteger(p.y) || p.y < 0 || p.y >= 1600)) invalid();
    if (p.action === "wheel" && (![p.deltaX, p.deltaY].every(v => Number.isInteger(v) && Math.abs(v) <= 2000) || (!p.deltaX && !p.deltaY))) invalid();
    if (p.action === "resize" && (!Number.isInteger(p.width) || p.width < 320 || p.width > 2560 || !Number.isInteger(p.height) || p.height < 240 || p.height > 1600)) invalid();
    if (p.action === "type" && (typeof p.text !== "string" || !p.text.length || p.text.length > 10000 || p.text.includes("\0"))) invalid();
    if (p.action === "press" && (typeof p.key !== "string" || !/^[A-Za-z0-9+ _]{1,64}$/.test(p.key))) invalid();
    if (p.action === "scroll" && ((p.direction !== undefined && !["up", "down", "left", "right"].includes(p.direction))
      || (p.amount !== undefined && (!Number.isInteger(p.amount) || p.amount < 1 || p.amount > 2000)))) invalid();
    if (p.action === "open") {
      if (typeof p.url !== "string" || p.url.length > 4096) invalid();
      let url;
      try { url = new URL(p.url); } catch { invalid(); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) invalid();
    }
  }
  if (Object.keys(body).length !== fields.length || Object.keys(body).some((key) => !fields.includes(key))) invalid();
  const { operation, ...payload } = body;
  return { operation, payload: { ...payload, identity: payload.identity === undefined || payload.identity === "" ? "default" : payload.identity } };
}

function browserResult(data, operation, nativeSessionId, payload, canControl, evidenceEnabled) {
  const invalid = () => { throw new HttpError(502, "browser_failed", "Browser operation failed"); };
  if (!browserObject(data) || data.version !== 1 || data.nativeSessionId !== nativeSessionId || !browserId(data.browserSessionId)
    || (data.identity === undefined ? "default" : data.identity) !== payload.identity
    || (payload.browserSessionId !== undefined && data.browserSessionId !== payload.browserSessionId)) invalid();
  const base = { version: 1, nativeSessionId, browserSessionId: data.browserSessionId, identity: payload.identity };
  const control = () => {
    if (!browserObject(data.control) || !["agent", "human"].includes(data.control.mode)) invalid();
    if (data.control.mode === "human" && !browserTime(data.control.expiresAt)) invalid();
    return data.control.mode === "agent" ? { mode: "agent" } : { mode: "human", expiresAt: data.control.expiresAt };
  };
  if (operation === "status") {
    if (data.available !== true || typeof data.ready !== "boolean" || !["tab", "browser"].includes(data.ownership)
      || data.capabilities?.liveView !== true || data.capabilities?.takeover !== true) invalid();
    const identities = data.identities === undefined && base.identity === "default"
      ? [{ name: "default", ready: data.ready }] : data.identities;
    if (!Array.isArray(identities) || !identities.length || identities.length > 8
      || identities.some((entry) => !browserObject(entry) || !browserIdentity(entry.name) || typeof entry.ready !== "boolean")
      || new Set(identities.map((entry) => entry.name)).size !== identities.length
      || !identities.some((entry) => entry.name === "default")
      || !identities.some((entry) => entry.name === base.identity && entry.ready === data.ready)) invalid();
    const evidence = evidenceEnabled && data.capabilities.evidence === 1;
    if (evidence && data.recording !== null && !identities.some(entry => entry.name === data.recording)) invalid();
    return { ...base, identities: identities.map(({ name, ready }) => ({ name, ready })), available: true, ready: data.ready, ownership: data.ownership,
      ...(evidence ? { recording: data.recording } : {}),
      capabilities: { liveView: true, takeover: true, ...(evidence ? { evidence: 1 } : {}) }, control: control(), permissions: { view: true, control: canControl } };
  }
  if (operation === "frame") {
    if (!browserId(data.frameId) || !browserTime(data.createdAt) || !Number.isInteger(data.width) || data.width < 320 || data.width > 2560 || !Number.isInteger(data.height) || data.height < 240 || data.height > 1600 || data.mimeType !== "image/jpeg"
      || typeof data.data !== "string" || data.data.length > 819200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.data)) invalid();
    const jpeg = Buffer.from(data.data, "base64");
    if (jpeg.length > 600 * 1024 || jpeg.length < 4 || jpeg.toString("base64") !== data.data
      || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) invalid();
    if (data.tabs !== undefined) {
      const tabs = data.tabs;
      if (!Array.isArray(tabs) || !tabs.length || tabs.length > 32
        || tabs.some(t => !browserObject(t) || !browserTabId(t.tabId) || typeof t.active !== "boolean"
          || typeof t.title !== "string" || t.title.length > 256 || t.title.includes("\0"))
        || new Set(tabs.map(t => t.tabId)).size !== tabs.length || tabs.filter(t => t.active).length !== 1) invalid();
      base.tabs = tabs.map(({ tabId, title, active }) => ({ tabId, title, active }));
    }
    if (!Array.isArray(data.refs) || data.refs.length > 100) invalid();
    const seen = new Set();
    const refs = data.refs.map((ref) => {
      if (!browserObject(ref) || !browserRef(ref.ref) || seen.has(ref.ref)
        || typeof ref.role !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(ref.role)
        || typeof ref.name !== "string" || ref.name.length > 512 || ref.name.includes("\0")) invalid();
      seen.add(ref.ref);
      return { ref: ref.ref, role: ref.role, name: ref.name };
    });
    let pageUrl = null;
    if (data.url !== undefined && data.url !== null) {
      if (typeof data.url !== "string" || data.url.length > 4096) invalid();
      try {
        const parsed = new URL(data.url);
        if ((!["http:", "https:"].includes(parsed.protocol) && parsed.href !== "about:blank") || parsed.username || parsed.password) invalid();
        pageUrl = parsed.href;
      } catch { invalid(); }
    }
    return { ...base, frameId: data.frameId, createdAt: data.createdAt, width: data.width, height: data.height,
      mimeType: "image/jpeg", data: data.data, url: pageUrl, refs, control: control() };
  }
  if (["acquire", "renew"].includes(operation)) {
    if (!browserId(data.leaseId) || !browserTime(data.expiresAt)) invalid();
    return { ...base, leaseId: data.leaseId, expiresAt: data.expiresAt };
  }
  if (data.accepted !== true) invalid();
  return { ...base, accepted: true };
}

export function createRuntime(runtimeConfig, dependencies = {}) {
  const normalizedConfig = normalizeConfig(runtimeConfig, dependencies.environment ?? process.env, dependencies);
  if (normalizedConfig.discoveredProfiles.length) {
    process.stderr.write(`pi-rpc-runtime discovered profiles: ${normalizedConfig.discoveredProfiles.join(", ")}\n`);
  }
  const resolveExecutable = dependencies.realpath ?? realpathSync;
  let executable;
  try {
    executable = resolveExecutable(normalizedConfig.executable);
  } catch (error) {
    throw new Error(`piRpcApi.executable could not be resolved: ${error.message}`);
  }
  if (typeof executable !== "string" || !executable.startsWith("/nix/store/")) {
    throw new Error("piRpcApi.executable must resolve to an immutable Nix store path");
  }
  const sandbox = { ...normalizedConfig.sandbox };
  if (sandbox.enable) {
    try {
      sandbox.executable = resolveExecutable(sandbox.executable);
    } catch (error) {
      throw new Error(`piRpcApi.sandbox.executable could not be resolved: ${error.message}`);
    }
    if (typeof sandbox.executable !== "string" || !sandbox.executable.startsWith("/nix/store/")) {
      throw new Error("piRpcApi.sandbox.executable must resolve to an immutable Nix store path");
    }
  }
  const config = { ...normalizedConfig, executable, sandbox, publicCatalog: dependencies.publicCatalog };
  const spawnProcess = dependencies.spawn;
  if (typeof spawnProcess !== "function") throw new Error("createRuntime requires dependencies.spawn");
  const now = dependencies.now ?? Date.now;
  // Diagnostics must never change task execution, even if an injected sink fails.
  const diagnose = (event, fields) => {
    try { dependencies.diagnostics?.record(event, fields); } catch { /* Best effort only. */ }
  };
  const postBroker = sandbox.enable ? createPostBroker({
    root: dependencies.postRoot ?? process.env.PI_POST_DIR ?? join(homedir(), ".pi", "agent", "post"),
    profiles: config.profiles, now,
  }) : null;
  let sharedDefaultsStore;
  const defaultsStore = async () => {
    if (!sharedDefaultsStore) {
      sharedDefaultsStore = dependencies.defaultsStore ? await dependencies.defaultsStore() : await createFileDefaultsStore(process.cwd(), async () => {
        const dir = process.env.PI_RPC_PI_PACKAGE_DIR;
        if (typeof dir !== "string" || !dir.startsWith("/nix/store/")) throw new Error("Packaged Pi SDK is unavailable");
        return import(pathToFileURL(join(dir, "dist/index.js")).href);
      });
    }
    return sharedDefaultsStore;
  };
  const uuid = dependencies.randomUUID ?? randomUUID;
  const signalProcessGroup = dependencies.signalProcessGroup ?? ((pid, signal) => process.kill(-pid, signal));
  const sessions = new Map();
  const bindEvidence = createEvidenceStore(now);
  let evidenceReads = 0;
  const creating = new Set();
  const conversationSources = new Set();
  const preparing = new Set();
  let shuttingDown = false;
  let closePromise = null;
  const browserSettingsPath = dependencies.browserSettingsPath ?? join(homedir(), ".pi", "agentbox-rpc-browser.json");
  let browserIdleTimeoutMs = config.browserEnabled ? loadBrowserIdleTimeout(browserSettingsPath) : null;
  let browserSettingsWrites = Promise.resolve();
  const mcpServers = managedMcpServerNames(runtimeConfig);
  const projectMcp = createProjectMcpStore(dependencies.projectMcpSettingsDir ?? join(homedir(), ".pi", "agentbox-rpc-project-mcp"), mcpServers);
  const projectMcpUnavailable = () => new HttpError(503, "project_mcp_unavailable", "Project MCP visibility settings are unavailable on the server.");
  const readProjectMcp = async (profileName) => {
    try { return await projectMcp.read(profileName); }
    catch { throw projectMcpUnavailable(); }
  };

  const history = createHistorySync(dependencies.historyIndexDir ?? join(homedir(), ".pi", "agentbox-rpc-history"), now);
  const historyPages = createHistoryPages(config.limits.maxRecordBytes);
  function reserveHistory(id, allowLive = false) {
    const key = `resume:${id.toLowerCase()}`;
    if (creating.has(key) || conversationSources.has(key) || (!allowLive && [...sessions.values(), ...preparing]
      .some(session => session.nativeSessionId.toLowerCase() === id.toLowerCase()))) {
      throw new HttpError(409, "session_active", "End the session or wait for the current operation to finish.");
    }
    creating.add(key);
    return () => creating.delete(key);
  }

  async function cleanHistory(profile, name, id, candidate) {
    const release = reserveHistory(id);
    try {
      const access = history.activity(id);
      if (access.pinned) throw new HttpError(409, "session_pinned", "Unpin the session first.");
      // Recheck access and the profile under the same reservation as resume,
      // moves and conversation replacement. Disk versions are rechecked below.
      const action = candidate ? retentionAction({ ...candidate, ...access }, config.retention, now()) : "purge";
      if (!action) return;
      if (shuttingDown || profile !== config.profiles.get(name)) throw new HttpError(409, "history_conflict", "History ownership changed or the server is stopping.");
      let changed;
      try { changed = await changeStoredHistory(profile, name, id, action, candidate); }
      catch { throw new HttpError(409, "history_conflict", "Requires unchanged, uniquely saved history and a valid archive for permanent deletion."); }
      if (!changed) throw new HttpError(404, "session_not_found", "Saved session not found.");
      if (action === "purge") history.forget(profile, name, id);
    } finally { release(); }
  }

  let sweeping;
  async function sweepHistory() {
    for (const [name, profile] of config.profiles) {
      if (shuttingDown) break;
      if (!profile.sessionDir) continue;
      let candidates;
      try { candidates = await history.scan(profile, name); }
      catch { process.stderr.write("pi-rpc: retention skipped an unavailable history index or incomplete scan\n"); continue; }
      for (const candidate of candidates) {
        if (shuttingDown) break;
        if (!retentionAction(candidate, config.retention, now())) continue;
        try { await cleanHistory(profile, name, candidate.id, candidate); }
        catch (error) {
          if (!["session_active", "session_pinned"].includes(error.code)) process.stderr.write("pi-rpc: retention skipped an unavailable or changed session\n");
        }
      }
    }
  }
  function runRetention() {
    if (!config.retention.enable || shuttingDown) return;
    return sweeping ??= sweepHistory().finally(() => { sweeping = undefined; });
  }

  // A container can be killed without delivering SIGTERM to this process. Save
  // membership at lifecycle transitions and freeze it before shutdown stops Pi.
  let restoring = false;
  function checkpoint() {
    if (shuttingDown || restoring) return;
    const rows = [];
    for (const session of sessions.values()) {
      if (session.status !== "running" || !session.profile.sessionDir || session.evidence) continue;
      // Use the supervisor's launch identity, not child-reported get_state data.
      rows.push({ profile: session.profileName, id: session.resume ?? session.id, processId: session.id });
    }
    try { history.saveLiveSessions(config.profiles, rows); }
    catch { process.stderr.write("pi-rpc: could not checkpoint live sessions\n"); }
  }

  function publishSession(session) {
    sessions.set(session.id, session);
    if (!config.restoreSessions || !session.profile.sessionDir || session.evidence) return;
    session.once("stopping", checkpoint);
    session.once("exit", checkpoint);
    checkpoint();
  }

  function validatePreset(name) {
    if (!config.resources || (name !== null && (typeof name !== "string" || !Object.hasOwn(config.resources.presets, name)))) {
      throw new HttpError(400, "invalid_resource_preset", "Choose a configured resource preset or Shared");
    }
    return name;
  }

  function sessionResources(profile, requested, resume) {
    if (!config.resources && requested === undefined) return;
    let name = requested;
    if (name === undefined && resume) name = history.resourcePreset(resume);
    if (name === undefined) name = Object.hasOwn(config.resources.defaults, profile) ? config.resources.defaults[profile] : null;
    return new SessionResources(config.resources, validatePreset(name), dependencies.requestResources);
  }

  async function awaitPlacement(session) {
    try {
      await session.resources.place(() => {
        if (shuttingDown || session.status !== "running") throw new Error("startup interrupted");
        history.saveResourcePreset(session.nativeSessionId, session.resources.name);
      });
    } catch {
      throw new HttpError(503, "resources_unavailable", "Could not place Pi in its session cgroup. Check the host resource broker and saved preset storage.");
    }
  }

  async function startSession(body, { selectedFolder, folder, evidenceOwner, restoredFrom } = {}) {
    let profile = selectedFolder?.profile ?? config.profiles.get(body.profile);
    if (body.resume !== undefined && profile.sessionDir === undefined) {
      throw new HttpError(400, "invalid_resume", "resume requires a profile-owned session directory");
    }
    if (body.resume !== undefined && [...sessions.values(), ...preparing].some((session) => session.nativeSessionId.toLowerCase() === body.resume.toLowerCase() && session.exit === null)) {
      throw new HttpError(409, "resume_in_use", "Pi session is already active");
    }
    // Native IDs are exclusive across profiles too, including canonical
    // directory aliases and copied session files with the same ID.
    const resumeKey = `resume:${body.resume?.toLowerCase()}`;
    if (body.resume && (creating.has(resumeKey) || conversationSources.has(resumeKey))) throw new HttpError(409, "resume_in_use", "Pi session is already being resumed or switched");
    const activeSessions = creating.size + [...sessions.values()].filter((session) => session.exit === null).length;
    if (activeSessions >= config.limits.maxSessions) throw new HttpError(429, "session_limit", "maximum active session count reached");
    const id = uuid();
    let session;
    // The sandbox publishes even a fresh header before spawning. Reserve
    // its native ID against resume, archive, move and retention meanwhile.
    const creationKey = body.resume ? resumeKey : `resume:${id.toLowerCase()}`;
    creating.add(creationKey);
    try {
      const hiddenMcp = await readProjectMcp(body.profile);
      const saved = body.resume ? await resolveHistorySession(profile, body.resume, { details: true, selection: true }) : undefined;
      const resources = sessionResources(body.profile, body.resourcePreset, body.resume);
      const resumePath = saved?.path;
      if (body.resume && !resumePath) throw new HttpError(404, "resume_not_found", "an exact, unique Pi session for this profile was not found");
      if (restoredFrom) {
        const marker = join(dirname(resumePath), `.archived-${body.resume.toLowerCase()}`);
        try { await lstat(marker); throw new HttpError(409, "archived", "session is archived"); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      if (saved && saved.cwd !== profile.cwd) {
        try { profile = (await selectFolder(config.profiles, saved.cwd, body.profile)).profile; }
        catch {
          // Automatic recovery must never rewrite history for a missing project.
          if (restoredFrom) throw new HttpError(400, "invalid_folder", "saved folder unavailable");
          // Only a missing project may fall back, never an inaccessible folder
          // or a symlink escaping the workspace. Pi also validates the header
          // cwd, so persist the fallback before launching the child.
          let missing = false;
          try { await stat(saved.cwd); }
          catch (error) { missing = error.code === "ENOENT"; }
          if (!(missing && profile.allowSubdirectories && containsFolder(saved.cwd, profile.cwd))) {
            throw new HttpError(400, "invalid_folder", "The saved session folder is unavailable or outside its workspace.");
          }
          await selectFolder(config.profiles, profile.cwd, body.profile);
          await rebaseHistorySession(profile, body.resume, saved, config.limits.maxRecordBytes);
        }
      }
      if (body.resume && !restoredFrom) {
        try { history.mark(body.resume); }
        catch {
          if (config.retention.enable) throw new HttpError(503, "history_unavailable", "Cannot safely record session access.");
        }
      }
      if (shuttingDown) throw new HttpError(503, "shutting_down", "runtime is shutting down");
      if (folder !== undefined) {
        const owner = config.profiles.get(body.profile);
        try {
          if (!owner.sessionDir) throw new Error("persistent session storage is required");
          await mkdir(owner.sessionDir, { recursive: true, mode: 0o700 });
          const root = await sessionFolderDirectory(owner);
          await writeSessionFolder(root, owner, body.profile, id, folder);
        } catch {
          throw new HttpError(409, "session_folders_unavailable", "The session folder could not be saved. No session was started.");
        }
      }
      if (shuttingDown) throw new HttpError(503, "shutting_down", "runtime is shutting down");
      let privateHistory;
      if (config.sandbox.enable) {
        await mkdir(profile.sessionDir, { recursive: true, mode: 0o700 });
        validateHistoryRoot(profile.cwd, profile.sessionDir);
        if (resumePath) validateHistoryRoot(profile.cwd, dirname(resumePath));
        privateHistory = await preparePrivateHistory(profile, body.resume ?? id, resumePath, config.limits.maxRecordBytes);
        if (shuttingDown) throw new HttpError(503, "shutting_down", "runtime is shutting down");
      }
      session = new Session({ id, resources, restoredFrom, privateHistory, evidence: evidenceOwner && bindEvidence(id, evidenceOwner), profileName: body.profile, profile, resume: body.resume, resumePath, name: body.name, folder, config, hiddenMcp, browserIdleTimeoutMs, postBroker, defaultsStore, spawnProcess, signalProcessGroup, now, uuid, diagnose });
      if (resources || saved?.selection) {
        session.conversationLocked = true;
        preparing.add(session);
        session.once("exit", () => preparing.delete(session));
        if (resources) await awaitPlacement(session);
        if (saved?.selection) {
          // Fast mode uses a slash prompt; unattended recovery sends no prompts.
          const selection = restoredFrom ? { ...saved.selection, fast: null } : saved.selection;
          await restoreMetadataSelection(session, selection, body.resume);
        }
        if (shuttingDown || session.status !== "running") throw new HttpError(503, "resume_interrupted", "session stopped during resume");
        session.conversationLocked = false;
        preparing.delete(session);
      }
      publishSession(session);
      return session;
    } catch (error) {
      if (session && preparing.has(session)) await session.stop("startup_failed");
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "spawn_failed", `failed to start Pi RPC process: ${error.message}`);
    } finally {
      creating.delete(creationKey);
    }
  }

  async function restoreLiveSessions() {
    restoring = true;
    try {
      const rows = history.liveSessions(config.profiles);
      if (!config.restoreSessions || !config.tokens.some(token => token.scopes.has("*") || token.scopes.has("sessions:create"))) return;
      // The image launches boot.d scripts (including the dedicated SSH agent)
      // after starting RPC. Wait once, never retry a launch or weaken validation.
      if (rows.some(row => config.profiles.get(row.profile).sshAgentForwarding)) {
        for (let attempt = 0; attempt < 100 && !shuttingDown; attempt++) {
          try { await lstat(config.sandbox.sshAgentSocket); break; }
          catch (error) { if (error.code !== "ENOENT") break; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      for (const { profile, id, processId } of rows) {
        if (shuttingDown || sessions.size >= config.limits.maxSessions) break;
        if (typeof id !== "string" || typeof processId !== "string" || !NATIVE_SESSION_ID_RE.test(id) || !NATIVE_SESSION_ID_RE.test(processId)) continue;
        try { await startSession({ profile, resume: id }, { restoredFrom: processId }); }
        catch { process.stderr.write("pi-rpc: skipped an unavailable live session\n"); }
      }
    } catch {
      process.stderr.write("pi-rpc: live session checkpoint unavailable\n");
    } finally {
      restoring = false;
      checkpoint();
    }
  }

  const server = createServer(async (request, response) => {
    securityHeaders(response);
    try {
      const origin = request.headers.origin;
      if (origin !== undefined) {
        if (typeof origin !== "string" || !config.allowedOrigins.has(origin)) {
          throw new HttpError(403, "origin_forbidden", "request origin is not allowed");
        }
        response.setHeader("Access-Control-Allow-Origin", origin);
        response.setHeader("Vary", "Origin");
      }
      const url = new URL(request.url, "http://runtime.invalid");
      const asset = WEB_ASSETS.get(url.pathname);
      if (asset && ["GET", "HEAD"].includes(request.method)) {
        response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-src blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
        response.setHeader("Content-Type", asset.type);
        response.setHeader("Content-Length", asset.data.length);
        return response.end(request.method === "HEAD" ? undefined : asset.data);
      }
      if (url.pathname === "/health/live" && request.method === "GET") {
        return json(response, 200, { status: "alive" });
      }
      if (restoring) throw new HttpError(503, "restoring", "runtime is reopening sessions");
      if (url.pathname === "/health/ready" && request.method === "GET") {
        return json(response, shuttingDown ? 503 : 200, { status: shuttingDown ? "shutting_down" : "ready" });
      }
      if (request.method === "OPTIONS") {
        if (origin === undefined) throw new HttpError(400, "origin_required", "Origin is required for preflight");
        response.statusCode = 204;
        response.setHeader("Access-Control-Allow-Headers", "authorization, content-type, last-event-id, x-pi-session-id");
        response.setHeader("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS");
        response.setHeader("Access-Control-Max-Age", "600");
        return response.end();
      }
      if (shuttingDown) throw new HttpError(503, "shutting_down", "runtime is shutting down");

      if (url.pathname === "/v1/profiles" && request.method === "GET") {
        authenticate(request, config, "profiles:read");
        try { config.refreshProfiles?.(); }
        catch { throw new HttpError(503, "profile_discovery_failed", "Project discovery failed. Existing projects remain available; retry Refresh after checking the workspace and discovery limit."); }
        return json(response, 200, { profiles: [...config.profiles.keys()], ...config.resources?.public });
      }
      if (url.pathname === "/v1/project-mcp" && ["GET", "PUT"].includes(request.method)) {
        authenticate(request, config, request.method === "GET" ? "sessions:read" : "sessions:write");
        const profile = url.searchParams.get("profile");
        if (!config.profiles.has(profile)) throw new HttpError(400, "invalid_profile", "a configured profile is required");
        if (request.method === "GET") return json(response, 200, { servers: mcpServers, hidden: await readProjectMcp(profile) });
        const body = await readJson(request, Math.min(config.limits.maxBodyBytes, MAX_PROJECT_MCP_BYTES + 128));
        if (!browserObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, "hidden")) {
          throw new HttpError(400, "invalid_project_mcp", "Expected an object with a hidden list.");
        }
        let hidden;
        try { hidden = validateHiddenMcp(body.hidden); }
        catch (error) { throw new HttpError(400, "invalid_project_mcp", error.message); }
        let saved;
        try { saved = await projectMcp.write(profile, hidden); }
        catch { throw projectMcpUnavailable(); }
        if (!saved) throw new HttpError(400, "invalid_project_mcp", "Only configured or previously saved MCP servers can be hidden.");
        return json(response, 200, { servers: mcpServers, hidden });
      }
      if (url.pathname === "/v1/browser/settings") {
        const token = authenticate(request, config, "browser:read");
        if (!config.browserEnabled) throw new HttpError(404, "browser_disabled", "Managed browser support is disabled.");
        const canWrite = token.scopes.has("*") || token.scopes.has("browser:settings");
        const settings = () => ({ idleTimeoutMs: browserIdleTimeoutMs, managedIdleTimeoutMs: config.managedBrowserIdleTimeoutMs, canWrite });
        if (request.method === "GET") return json(response, 200, settings());
        if (request.method !== "PUT") throw new HttpError(405, "method_not_allowed", "method not allowed");
        if (!canWrite) throw new HttpError(403, "insufficient_scope", "scope browser:settings is required");
        const body = await readJson(request, 128);
        if (!validBrowserSettings(body)) {
          throw new HttpError(400, "invalid_browser_settings", "idleTimeoutMs must be null, 0, or an integer from 10000 to 3600000.");
        }
        const update = browserSettingsWrites.then(async () => {
          await storeBrowserIdleTimeout(browserSettingsPath, body.idleTimeoutMs);
          browserIdleTimeoutMs = body.idleTimeoutMs;
        });
        browserSettingsWrites = update.catch(() => {});
        try { await update; }
        catch { throw new HttpError(503, "browser_settings_unavailable", "Could not save browser settings on the server."); }
        return json(response, 200, settings());
      }
      if (url.pathname === "/v1/folders" && request.method === "GET") {
        authenticate(request, config, "profiles:read");
        try { return json(response, 200, await browseFolders(config.profiles, url.searchParams.get("path"))); }
        catch { throw new HttpError(400, "invalid_folder", "Choose an accessible folder within a configured workspace."); }
      }
      if (url.pathname === "/v1/session-folders" && ["GET", "PUT", "DELETE"].includes(request.method)) {
        authenticate(request, config, request.method === "GET" ? "sessions:read" : "sessions:write");
        const profileName = url.searchParams.get("profile");
        if (!config.profiles.has(profileName)) throw new HttpError(400, "invalid_profile", "a configured profile is required");
        const profile = config.profiles.get(profileName);
        let body, folder;
        if (request.method === "PUT") {
          body = await readJson(request, config.limits.maxBodyBytes);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some((key) => !["id", "folder", "importOnly"].includes(key))
            || (Object.hasOwn(body, "importOnly") && typeof body.importOnly !== "boolean")
            || typeof body.id !== "string" || !NATIVE_SESSION_ID_RE.test(body.id)) {
            throw new HttpError(400, "invalid_session_folder", "expected {id: native session UUID, folder: string, importOnly?: boolean}");
          }
          try { folder = normalizeSessionFolder(body.folder); }
          catch (error) { throw new HttpError(400, "invalid_session_folder", error.message); }
        } else if (request.method === "DELETE") {
          body = await readJson(request, config.limits.maxBodyBytes);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some((key) => key !== "folder")
            || typeof body.folder !== "string") {
            throw new HttpError(400, "invalid_session_folder", "expected {folder: string}");
          }
          try { folder = normalizeSessionFolder(body.folder); }
          catch (error) { throw new HttpError(400, "invalid_session_folder", error.message); }
          if (!folder) throw new HttpError(400, "invalid_session_folder", "folder must not be empty");
        }
        let root;
        try { root = await sessionFolderDirectory(profile); }
        catch (error) { throw new HttpError(409, "session_folders_unavailable", error.message); }
        if (request.method === "PUT" && body) {
          const owned = [...sessions.values()].some((session) => session.profileName === profileName && session.nativeSessionId === body.id && !session.exit);
          if (!owned && !await resolveHistorySession(profile, body.id)) throw new HttpError(404, "session_not_found", "an exact, unique Pi session for this profile was not found");
        }
        try {
          if (request.method === "GET") {
            const assignments = new Map((await listSessionFolders(root, profile, profileName)).map((item) => [item.id, item.folder]));
            // Pi may not persist its header until the first prompt. Include new
            // sessions immediately so other browsers see their chosen group.
            for (const session of sessions.values()) {
              if (session.profileName === profileName && session.folder !== undefined && !assignments.has(session.nativeSessionId)) assignments.set(session.nativeSessionId, session.folder);
            }
            return json(response, 200, { folders: [...assignments].map(([id, folder]) => ({ id, folder })) });
          }
          if (request.method === "DELETE") {
            const result = await deleteSessionFolder(root, profile, profileName, folder);
            const ids = new Set(result.ungrouped.map((item) => item.id));
            // Active sessions may not have a native JSONL yet; still clear their
            // live folder label so other browsers stop showing the group.
            for (const session of sessions.values()) {
              if (session.profileName !== profileName || !session.folder || !sessionFolderMatches(folder, session.folder)) continue;
              if (!ids.has(session.nativeSessionId)) {
                await writeSessionFolder(root, profile, profileName, session.nativeSessionId, "");
                result.ungrouped.push({ id: session.nativeSessionId, folder: "" });
                ids.add(session.nativeSessionId);
              }
              session.folder = "";
            }
            return json(response, 200, result);
          }
          folder = await writeSessionFolder(root, profile, profileName, body.id, folder, { importOnly: body.importOnly });
          for (const session of sessions.values()) {
            if (session.profileName === profileName && session.nativeSessionId === body.id) session.folder = folder;
          }
          return json(response, 200, { id: body.id, folder });
        } catch {
          throw new HttpError(409, "session_folders_unavailable", "session folder storage is inaccessible, over its directory limit, or could not be updated");
        }
      }
      if (url.pathname === "/v1/sync" && request.method === "GET") {
        authenticate(request, config, "sessions:read");
        const name = url.searchParams.get("profile"), profile = config.profiles.get(name);
        if (!profile) throw new HttpError(400, "invalid_profile", "a configured profile is required");
        let result;
        try { result = await history.sync(profile, name, url.searchParams.get("cursor")); }
        catch { throw new HttpError(503, "sync_unavailable", "History index or complete scan unavailable. Keep the previous checkpoint."); }
        return json(response, 200, result);
      }
      const savedAction = /^\/v1\/history\/([^/]+)\/(messages|permanent|open|pin)$/.exec(url.pathname);
      if (savedAction) {
        const [, id, action] = savedAction;
        authenticate(request, config, action === "messages" ? "sessions:read" : action === "permanent" ? "sessions:purge" : "sessions:write");
        const name = url.searchParams.get("profile"), profile = config.profiles.get(name);
        if (!profile) throw new HttpError(400, "invalid_profile", "a configured profile is required");
        if (!NATIVE_SESSION_ID_RE.test(id)) throw new HttpError(400, "invalid_session", "an exact native session UUID is required");
        if (request.method !== ({ messages: "GET", permanent: "DELETE", open: "POST", pin: "POST" })[action]) {
          throw new HttpError(405, "method_not_allowed", "method not allowed");
        }
        if (action === "messages") {
          for (const command of ["get_state", "get_entries"]) {
            if (!profile.allowedCommands.has(command)) throw new HttpError(403, "command_forbidden", `History reads require allowed command ${command}`);
          }
          let page;
          try { page = await historyPages(profile, name, id, url.searchParams); }
          catch (error) {
            if (error instanceof PageError) throw new HttpError(error.status, error.code, error.message);
            throw new HttpError(409, "history_unavailable", "History changed or is not a supported Pi transcript.");
          }
          if (!page) throw new HttpError(404, "session_not_found", "Saved session not found.");
          return json(response, 200, page);
        }
        if (action === "permanent") {
          if (request.headers["x-pi-session-id"] !== id) throw new HttpError(400, "invalid_session_precondition", "Confirm the native UUID in X-Pi-Session-Id.");
          await cleanHistory(profile, name, id);
          response.statusCode = 204;
          return response.end();
        }
        let pinned;
        if (action === "pin") {
          const body = await readJson(request, 128);
          if (typeof body?.pinned !== "boolean" || Object.keys(body).length !== 1) throw new HttpError(400, "invalid_pin", "Expected {pinned: boolean}.");
          pinned = body.pinned;
        }
        const release = reserveHistory(id, true);
        try {
          const live = [...sessions.values()].some(s => s.nativeSessionId === id && s.profileName === name && !s.exit);
          if (!profile.sessionDir || (!live && !await resolveHistorySession(profile, id))) throw new HttpError(404, "session_not_found", "Saved session not found.");
          return json(response, 200, history.mark(id, pinned));
        } finally { release(); }
      }
      if (url.pathname === "/v1/history" && request.method === "GET") {
        authenticate(request, config, "sessions:read");
        const profileName = url.searchParams.get("profile");
        if (!config.profiles.has(profileName)) throw new HttpError(400, "invalid_profile", "a configured profile is required");
        return json(response, 200, await listHistory(config.profiles.get(profileName), profileName, { includeArchived: url.searchParams.get("includeArchived") === "true" }));
      }
      const historical = /^\/v1\/history\/([^/]+)$/.exec(url.pathname);
      if (historical && request.method === "DELETE") {
        authenticate(request, config, "sessions:delete");
        const profile = config.profiles.get(url.searchParams.get("profile"));
        if (!profile) throw new HttpError(400, "invalid_profile", "a configured profile is required");
        const id = historical[1];
        if (!NATIVE_SESSION_ID_RE.test(id)) throw new HttpError(400, "invalid_session", "an exact native session UUID is required");
        if ([...sessions.values(), ...preparing].some((session) => session.nativeSessionId.toLowerCase() === id.toLowerCase() && !session.exit) || creating.has(`resume:${id.toLowerCase()}`) || conversationSources.has(`resume:${id.toLowerCase()}`)) {
          throw new HttpError(409, "session_active", "Archive the running session instead.");
        }
        const reservation = `resume:${id.toLowerCase()}`;
        creating.add(reservation); // Exclude concurrent resume while archiving.
        try {
          if (!await resolveHistorySession(profile, id)) throw new HttpError(404, "session_not_found", "saved session not found");
          try { await archiveHistory(profile, id); }
          catch { throw new HttpError(502, "archive_failed", "saved session could not be archived"); }
          for (const [key, session] of sessions) {
            if (session.exit && session.nativeSessionId.toLowerCase() === id.toLowerCase()) { session.evidence?.dispose(); sessions.delete(key); }
          }
        } finally { creating.delete(reservation); }
        response.statusCode = 204;
        return response.end();
      }
      const historyMove = /^\/v1\/history\/([^/]+)\/move$/.exec(url.pathname);
      if (historyMove && request.method === "POST") {
        authenticate(request, config, "sessions:write");
        const id = historyMove[1];
        if (!NATIVE_SESSION_ID_RE.test(id)) throw new HttpError(400, "invalid_session", "an exact native session UUID is required");
        const body = await readJson(request, config.limits.maxBodyBytes);
        if (!body || typeof body !== "object" || Array.isArray(body)
          || Object.keys(body).some((key) => !["profile", "targetProfile", "folder"].includes(key))
          || typeof body.profile !== "string" || typeof body.targetProfile !== "string"
          || (Object.hasOwn(body, "folder") && typeof body.folder !== "string")) {
          throw new HttpError(400, "invalid_history_move", "expected {profile, targetProfile, folder?: string}");
        }
        if (!config.profiles.has(body.profile) || !config.profiles.has(body.targetProfile)) {
          throw new HttpError(400, "invalid_profile", "configured source and target profiles are required");
        }
        if (body.profile === body.targetProfile) {
          throw new HttpError(400, "invalid_history_move", "source and target profiles must differ");
        }
        let folder = "";
        if (body.folder !== undefined) {
          try { folder = normalizeSessionFolder(body.folder); }
          catch (error) { throw new HttpError(400, "invalid_session_folder", error.message); }
        }
        if ([...sessions.values(), ...preparing].some((session) => session.nativeSessionId.toLowerCase() === id.toLowerCase() && !session.exit)
          || creating.has(`resume:${id.toLowerCase()}`) || conversationSources.has(`resume:${id.toLowerCase()}`)) {
          throw new HttpError(409, "session_active", "End the running session before moving it to another project.");
        }
        const reservation = `resume:${id.toLowerCase()}`;
        creating.add(reservation);
        try {
          try {
            return json(response, 200, await moveHistorySession(
              config.profiles.get(body.profile), body.profile,
              config.profiles.get(body.targetProfile), body.targetProfile,
              id, { folder, maxBytes: config.limits.maxRecordBytes },
            ));
          } catch (error) {
            const message = error?.message || "history could not be moved";
            if (message.includes("not uniquely persisted") || message.includes("not found")) {
              throw new HttpError(404, "session_not_found", "an exact, unique Pi session for this profile was not found");
            }
            if (message.includes("must differ") || message.includes("no session directory") || message.includes("maxBytes")) {
              throw new HttpError(400, "invalid_history_move", message);
            }
            if (message.includes("exceeds size limit") || message.includes("EEXIST") || message.includes("changed") || message.includes("unsupported") || message.includes("invalid source")) {
              throw new HttpError(409, "history_move_conflict", message);
            }
            throw new HttpError(502, "history_move_failed", message);
          }
        } finally { creating.delete(reservation); }
      }
      if (url.pathname === "/v1/sessions" && request.method === "GET") {
        authenticate(request, config, "sessions:read");
        return json(response, 200, { sessions: [...sessions.values()].map((session) => session.metadata()) });
      }
      if (url.pathname === "/v1/sessions" && request.method === "POST") {
        authenticate(request, config, "sessions:create");
        const body = await readJson(request, config.limits.maxBodyBytes);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid_session", "session request must be an object");
        const keys = Object.keys(body);
        if (keys.some((key) => !["profile", "cwd", "resume", "name", "folder", "verificationEvidence", "resourcePreset"].includes(key))) throw new HttpError(400, "invalid_session", "session request contains an unknown field");
        let evidenceOwner;
        if (body.verificationEvidence !== undefined) {
          if (body.verificationEvidence !== true || body.resume !== undefined) throw new HttpError(400, "invalid_session", "verificationEvidence requires a fresh session and true");
          evidenceOwner = authenticate(request, config, "browser:evidence");
          if (!config.recordingEnabled) throw new HttpError(409, "browser_evidence_unsupported", "Browser recording is disabled");
        }
        if (body.profile !== undefined && (typeof body.profile !== "string" || !config.profiles.has(body.profile))) throw new HttpError(400, "invalid_profile", "a configured profile is required");
        if (body.profile === undefined && body.cwd === undefined) body.profile = config.profiles.has("default") ? "default" : config.profiles.keys().next().value;
        let folder;
        if (body.folder !== undefined) {
          authenticate(request, config, "sessions:write");
          if (body.resume !== undefined) throw new HttpError(400, "invalid_session_folder", "resuming retains the saved session folder");
          try { folder = normalizeSessionFolder(body.folder); }
          catch (error) { throw new HttpError(400, "invalid_session_folder", error.message); }
        }
        let selectedFolder;
        if (body.cwd !== undefined) {
          if (body.resume !== undefined) throw new HttpError(400, "invalid_folder", "resumed sessions retain their saved folder");
          try { selectedFolder = await selectFolder(config.profiles, body.cwd, body.profile); }
          catch { throw new HttpError(400, "invalid_folder", "Choose an accessible folder within a configured workspace."); }
          body.profile = selectedFolder.name;
        }
        if (body.resume !== undefined && (typeof body.resume !== "string" || !NATIVE_SESSION_ID_RE.test(body.resume))) {
          throw new HttpError(400, "invalid_resume", "resume must be an exact UUID session ID");
        }
        if (body.name !== undefined && (typeof body.name !== "string" || body.name.length < 1 || body.name.length > 200 || /[\u0000-\u001f\u007f]/.test(body.name))) {
          throw new HttpError(400, "invalid_name", "name must be 1-200 characters without controls");
        }
        if (body.resume && body.resourcePreset !== undefined) authenticate(request, config, "sessions:write");
        const session = await startSession(body, { selectedFolder, folder, evidenceOwner });
        return json(response, 201, { session: session.metadata() });
      }

      const match = /^\/v1\/sessions\/([^/]+)(?:\/(rpc|events|ui|conversation|export|usage|resources|auto|uploads|downloads|artifacts\/[a-f0-9-]{36}|browser(?:\/frame|\/control)?|subagents\/[^/]+))?$/.exec(url.pathname);
      if (!match || !SESSION_ID_RE.test(match[1])) throw new HttpError(404, "not_found", "route not found");
      const session = sessions.get(match[1]);
      const action = match[2];
      if (action?.startsWith("artifacts/")) {
        const principal = authenticate(request, config, "browser:evidence");
        authenticate(request, config, "sessions:read");
        if (!["GET", "DELETE"].includes(request.method)) throw new HttpError(405, "method_not_allowed", "Use GET or DELETE");
        const store = session?.evidence;
        const item = config.recordingEnabled && store?.owner === principal && session.id === session.nativeSessionId
          && !session.stopping && store.get(action.slice("artifacts/".length));
        if (!item) throw new HttpError(404, "artifact_not_found", "Evidence unavailable");
        response.setHeader("Cache-Control", "no-store");
        if (request.method === "DELETE") { store.release(item); response.writeHead(204); return response.end(); }
        if (evidenceReads >= 4) throw new HttpError(429, "browser_busy", "Too many active transfers");
        evidenceReads++;
        response.once("close", () => { evidenceReads--; });
        response.setTimeout(30000, () => response.destroy());
        response.writeHead(200, { "Content-Type": item.meta.mimeType, "Content-Length": item.bytes.length, "X-Content-Type-Options": "nosniff" });
        return response.end(item.bytes);
      }
      if (!session) throw new HttpError(404, "session_not_found", "session not found");
      if (session.evidence && request.method !== "GET" && authenticate(request, config, "browser:evidence") !== session.evidence.owner) {
        throw new HttpError(403, "insufficient_scope", "Verification session belongs to another principal");
      }
      if (action === "resources" && session.resources) {
        const write = request.method === "PUT";
        authenticate(request, config, write ? "sessions:write" : "sessions:read");
        if (!write && request.method !== "GET") throw new HttpError(405, "method_not_allowed", "Use GET or PUT");
        const resources = session.resources;
        let name;
        if (write) {
          const body = await readJson(request, config.limits.maxBodyBytes);
          if (!body || Object.keys(body).length !== 1) throw new HttpError(400, "invalid_resource_preset", "Expected resourcePreset only");
          name = validatePreset(body.resourcePreset);
        }
        checkNativePrecondition(request, session, sessions.get(session.id));
        if (sessions.get(session.id) !== session || session.status !== "running" || session.conversationLocked || resources.updating) {
          throw new HttpError(409, "session_busy", "Refresh and retry on the running session");
        }
        if (write) resources.updating = true;
        try {
          const stats = write ? await resources.apply("set", name) : await resources.request({ action: "read", group: resources.group });
          if (write) history.saveResourcePreset(session.nativeSessionId, name);
          return json(response, 200, { ...stats, resourcePreset: resources.name, launchPreset: resources.launchPreset });
        } catch {
          throw new HttpError(503, "resources_unavailable", "Could not confirm session resources. Check the resource broker before retrying.");
        } finally { if (write) resources.updating = false; }
      }
      if (action === "usage" || action?.startsWith("subagents/")) {
        authenticate(request, config, "sessions:read");
        if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "usage and subagent transcripts are read-only");
        const taskId = action.slice("subagents/".length);
        if (action !== "usage" && !TASK_ID_RE.test(taskId)) throw new HttpError(400, "invalid_task_id", "a workflow task UUID is required");
        const commands = ["get_state", "get_entries"];
        if (action === "usage") commands.push("get_session_stats");
        for (const command of commands) {
          if (!session.profile.allowedCommands.has(command)) throw new HttpError(403, "command_forbidden", `this read requires allowed command ${command}`);
        }
        const child = session.child, nativeSessionId = session.nativeSessionId;
        const validate = () => {
          if (!request.headers["x-pi-session-id"]) throw new HttpError(400, "invalid_session_precondition", "X-Pi-Session-Id is required for this read");
          checkNativePrecondition(request, session, sessions.get(session.id));
          if (session.child !== child || session.nativeSessionId !== nativeSessionId) throw new HttpError(409, "conversation_stale", "parent changed during read");
          if (session.status !== "running") throw new HttpError(409, "session_not_running", "parent session is not running");
          if (session.conversationLocked) throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
        };
        validate();
        const state = await session.sendCommand({ type: "get_state" }, true);
        validate();
        if (!state.success || state.data?.sessionId !== nativeSessionId) throw new HttpError(409, "conversation_stale", "parent identity could not be confirmed");
        let entries;
        try { entries = await session.sendCommand({ type: "get_entries" }, true); }
        catch (error) {
          if (action !== "usage" || error.code !== "snapshot_too_large") throw error;
        }
        validate();
        // Large histories may exceed the transport limit. Pi can still count
        // its own entries locally; do not claim that this includes any children.
        if (action === "usage" && (!entries || entries.data?.entries?.length > MAX_ENTRIES)) {
          const stats = await session.sendCommand({ type: "get_session_stats" }, true);
          validate();
          if (!stats.success || stats.data?.sessionId !== nativeSessionId || !stats.data.tokens) {
            throw new HttpError(502, "invalid_snapshot", "Pi did not return valid session statistics");
          }
          const { input, output, cacheRead, cacheWrite, total } = stats.data.tokens;
          const main = { input, output, cacheRead, cacheWrite, totalTokens: total, cost: stats.data.cost };
          if (!Object.values(main).every(n => Number.isFinite(n) && n >= 0)) throw new HttpError(502, "invalid_snapshot", "Invalid usage totals");
          return json(response, 200, { nativeSessionId, main, total: main, children: [], models: [], incomplete: true });
        }
        const taskProfile = session.taskProfile ?? session.profile;
        let tasks;
        try {
          if (!entries.success) throw new Error();
          tasks = parentTasks(entries.data, session.subagentProgress, nativeSessionId);
        } catch { throw new HttpError(502, "invalid_snapshot", "Pi did not return a valid parent tree"); }
        if (action === "usage") {
          const usage = await sessionUsage({ entries: entries.data.entries, tasks, profile: taskProfile, maxBytes: config.limits.maxRecordBytes });
          validate();
          return json(response, 200, { nativeSessionId, ...usage });
        }
        if (!tasks.has(taskId)) throw new HttpError(404, "subagent_not_found", "task is not a child of this parent branch");
        // Authorization must precede all filesystem access, including directory scans.
        let transcript;
        try { transcript = await readSubagentHistory(taskProfile, taskId, config.limits.maxRecordBytes); }
        catch { throw new HttpError(404, "subagent_history_unavailable", "unique bounded child history is not available"); }
        validate();
        return json(response, 200, { nativeSessionId, taskId, ...transcript });
      }

      if (["browser", "browser/frame", "browser/control"].includes(action)) {
        const token = authenticate(request, config, "sessions:read");
        authenticate(request, config, "browser:read");
        const control = action === "browser/control";
        if (request.method !== (control ? "POST" : "GET")) throw new HttpError(405, "method_not_allowed", "method not allowed");
        const hasScope = (scope) => token.scopes.has("*") || token.scopes.has(scope);
        const canControl = hasScope("sessions:write") && hasScope("browser:control") && session.profile.allowedCommands.has("prompt");
        if (control) {
          authenticate(request, config, "sessions:write");
          authenticate(request, config, "browser:control");
          if (request.headers.origin === undefined) throw new HttpError(403, "origin_required", "Origin is required for browser control");
          if (!session.profile.allowedCommands.has("prompt")) throw new HttpError(403, "command_forbidden", "browser control requires allowed command prompt");
        }
        if (!session.profile.allowedCommands.has("get_state")) throw new HttpError(403, "command_forbidden", "browser reads require allowed command get_state");
        const child = session.child, nativeSessionId = session.nativeSessionId, channel = session.browserChannel;
        const validate = () => {
          if (!request.headers["x-pi-session-id"]) throw new HttpError(400, "invalid_session_precondition", "X-Pi-Session-Id is required for browser requests");
          if (sessions.get(session.id) !== session || session.child !== child || session.nativeSessionId !== nativeSessionId) {
            channel?.close();
            throw new HttpError(409, "browser_session_changed", "Browser session changed");
          }
          checkNativePrecondition(request, session, sessions.get(session.id));
          if (session.status !== "running") throw new HttpError(409, "session_not_running", "session is not running");
          if (session.conversationLocked) throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
          if (!channel || session.browserChannel !== channel) throw new HttpError(503, "browser_unavailable", "Browser bridge is unavailable");
          if (channel.closed) throw new HttpError(503, "browser_bridge_closed", "Browser bridge closed after a timeout or protocol failure. Restart the conversation process to reconnect.");
        };
        validate();
        if (session.browserPending >= 4) throw new HttpError(429, "browser_busy", "Browser is busy");
        session.browserPending++;
        session.touch();
        try {
          let operation = action === "browser" ? "status" : "frame", payload = { identity: "default" };
          if (url.searchParams.has("identity")) {
            const identity = url.searchParams.get("identity");
            if (control || url.searchParams.getAll("identity").length !== 1 || (identity !== "" && !browserIdentity(identity))) {
              throw new HttpError(400, "invalid_browser_request", "Invalid browser request");
            }
            payload.identity = identity === "" ? "default" : identity;
          }
          if (control) {
            const body = await readJson(request, Math.min(config.limits.maxBodyBytes, 64 * 1024));
            validate();
            ({ operation, payload } = browserRequest(body));
          }
          const principal = createHash("sha256").update("pi-browser-principal-v1\0").update(token.digest).digest("hex");
          let data;
          try { data = await channel.request(nativeSessionId, operation, payload, principal); }
          catch (error) {
            validate();
            const statuses = { browser_unavailable: 503, browser_busy: 429, browser_control_held: 409, browser_lease_invalid: 409,
              browser_frame_stale: 409, invalid_browser_request: 400, browser_session_changed: 409, browser_failed: 502 };
            const code = Object.hasOwn(statuses, error?.code) ? error.code : "browser_failed";
            // Even a replacement transport implementation cannot leak its message.
            throw new HttpError(statuses[code], code, "Browser request could not be completed");
          }
          validate();
          let result;
          try { result = browserResult(data, operation, nativeSessionId, payload, canControl, !!session.evidence); }
          catch (error) { channel.close(); throw error; }
          // Browser deadlines are server timestamps. Include a server clock
          // sample so web clients need not compare them to their wall clock.
          if (operation === "frame" || operation === "acquire" || operation === "renew") result.serverTime = now();
          return json(response, 200, result);
        } finally { session.browserPending--; session.touch(); }
      }

      if ((action === "conversation" && ["GET", "POST"].includes(request.method)) || (action === "export" && request.method === "GET")) {
        authenticate(request, config, "sessions:read");
        const mutate = request.method === "POST";
        let body;
        if (mutate) {
          authenticate(request, config, "sessions:write");
          body = await readJson(request, config.limits.maxBodyBytes);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some((key) => !["action", "entryId", "expectedNativeSessionId", "expectedLeafId"].includes(key))
            || !["revert", "fork"].includes(body.action)
            || typeof body.entryId !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(body.entryId)
            || typeof body.expectedNativeSessionId !== "string" || !NATIVE_SESSION_ID_RE.test(body.expectedNativeSessionId)
            || !(body.expectedLeafId === null || (typeof body.expectedLeafId === "string" && /^[A-Za-z0-9-]{1,128}$/.test(body.expectedLeafId)))) {
            throw new HttpError(400, "invalid_conversation", "action, entryId, expectedNativeSessionId and expectedLeafId are required; paths are not accepted");
          }
          if (body.action === "fork") authenticate(request, config, "sessions:create");
        }
        for (const command of mutate ? ["get_state", "get_entries", "prompt"] : ["get_state", "get_entries"]) {
          if (!session.profile.allowedCommands.has(command)) throw new HttpError(403, "command_forbidden", `conversation requires allowed command ${command}`);
        }
        if (mutate && !session.profile.sessionDir) throw new HttpError(409, "history_unavailable", "conversation changes require a profile-owned session directory");
        if (session.conversationLocked) throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
        if (session.status !== "running" || sessions.get(session.id) !== session) throw new HttpError(409, "session_not_running", "session is not running");
        if (session.browserPending || session.pending.size || session.lateReads.size || session.pendingUi.size || session.uncertainWrite
          || session.agentBusy || session.agentCompacting || session.compactRpc?.status === "pending" || session.promptRpc?.status === "pending") {
          throw new HttpError(409, "conversation_busy", "wait for Pi to settle and resolve pending commands or dialogs; uncertain writes require restarting the session");
        }
        if (session.resources?.updating) throw new HttpError(409, "session_busy", "Resource update in progress");
        session.conversationLocked = true;
        let child, reservation, sourceReservation, committed = false;
        const readSnapshot = async (target) => {
          const state = await target.sendCommand({ type: "get_state" }, true);
          if (!state.success || !NATIVE_SESSION_ID_RE.test(state.data?.sessionId ?? "")) throw new HttpError(502, "invalid_snapshot", "Pi did not return a valid session state");
          if (state.data.isStreaming !== false || state.data.isCompacting !== false || state.data.pendingMessageCount !== 0
            || target.pendingUi.size || target.agentBusy || target.uncertainWrite) {
            throw new HttpError(409, "conversation_busy", "Pi must be idle with no queued messages or dialogs");
          }
          const entries = await target.sendCommand({ type: "get_entries" }, true);
          let branch;
          try {
            if (!entries.success) throw new Error();
            branch = conversationBranch(entries.data);
          } catch { throw new HttpError(502, "invalid_snapshot", "Pi did not return a valid conversation tree"); }
          return { nativeSessionId: state.data.sessionId, state: state.data, data: entries.data, branch };
        };
        try {
          const revision = session.revision;
          const snapshot = await readSnapshot(session);
          if (revision !== session.revision || session.pendingUi.size || session.agentBusy) throw new HttpError(409, "conversation_busy", "conversation changed while reading");
          if (action === "export") {
            return json(response, 200, {
              format: "agentbox-conversation", version: 1, exportedAt: new Date().toISOString(),
              nativeSessionId: snapshot.nativeSessionId, leafId: snapshot.data.leafId,
              name: snapshot.state.sessionName || session.name || "Untitled session",
              profile: session.profileName, cwd: session.profile.cwd,
              entries: snapshot.data.entries,
            });
          }
          if (!mutate) {
            return json(response, 200, {
              nativeSessionId: snapshot.nativeSessionId, leafId: snapshot.data.leafId,
              messages: snapshot.branch.filter((entry) => entry.type === "message").map(({ id, parentId, message }) => ({ entryId: id, parentId, message })),
            });
          }
          if (body.expectedNativeSessionId !== snapshot.nativeSessionId || body.expectedLeafId !== snapshot.data.leafId) {
            throw new HttpError(409, "conversation_stale", "conversation identity or leaf changed; refresh before retrying");
          }
          const settings = conversationSettings(snapshot.state);
          const auto = modeSelection(session.autoMode), fast = modeSelection(session.fastMode);
          const targetRole = body.action === "fork" ? "assistant" : "user";
          const index = snapshot.branch.findIndex((entry) => entry.id === body.entryId && entry.type === "message" && entry.message?.role === targetRole);
          if (index < 0) throw new HttpError(400, "invalid_entry", `entryId must select ${targetRole === "assistant" ? "an assistant" : "a user"} message on the current branch`);
          let draft = { text: "", images: [] };
          if (body.action === "revert") {
            try { draft = conversationDraft(snapshot.branch[index].message); }
            catch { throw new HttpError(409, "unsupported_message", "selected message cannot be restored losslessly as a draft"); }
          }
          const hiddenMcp = await readProjectMcp(session.profileName);
          if (creating.size + [...sessions.values()].filter((value) => value.exit === null).length >= config.limits.maxSessions) {
            throw new HttpError(429, "session_limit", "conversation changes require capacity for one replacement child");
          }
          const nativeId = uuid();
          reservation = `resume:${nativeId.toLowerCase()}`;
          sourceReservation = `resume:${snapshot.nativeSessionId.toLowerCase()}`;
          if (creating.has(sourceReservation) || conversationSources.has(sourceReservation) || [...sessions.values()].some((value) => value !== session && value.exit === null && value.nativeSessionId.toLowerCase() === snapshot.nativeSessionId.toLowerCase())) {
            sourceReservation = null;
            throw new HttpError(409, "resume_in_use", "source native session has another owner");
          }
          creating.add(reservation);
          conversationSources.add(sourceReservation);
          const prefix = snapshot.branch.slice(0, index + (body.action === "fork" ? 1 : 0));
          let path;
          try { path = await createConversationHistory(session.profile, snapshot.nativeSessionId, snapshot.data, prefix, nativeId, config.limits.maxRecordBytes); }
          catch (error) {
            const reason = error instanceof ConversationHistoryError ? error.message : "source history could not be safely read or the child history could not be published";
            throw new HttpError(409, "history_unavailable", `${reason}; no source files were changed`);
          }
          if (shuttingDown) throw new HttpError(503, "shutting_down", "runtime is shutting down");
          try {
            const privateHistory = config.sandbox.enable ? await preparePrivateHistory(session.profile, nativeId, path, config.limits.maxRecordBytes,
              { source: session.taskProfile, entries: prefix }) : undefined;
            if (shuttingDown) throw new Error("runtime is shutting down");
            child = new Session({ privateHistory, resources: sessionResources(session.profileName, session.resources?.name), id: body.action === "fork" ? uuid() : session.id, profileName: session.profileName, profile: session.profile,
              resume: nativeId, resumePath: path, config, hiddenMcp, browserIdleTimeoutMs, postBroker, defaultsStore, spawnProcess, signalProcessGroup, now, uuid, diagnose });
          } catch { throw new HttpError(502, "spawn_failed", "failed to start conversation child; source is unchanged"); }
          child.conversationLocked = true;
          preparing.add(child);
          // Retain ownership after a bounded stop timeout, then release it on
          // the actual late exit rather than leaking capacity until restart.
          child.once("exit", () => {
            preparing.delete(child);
            creating.delete(reservation);
          });
          if (child.resources) await awaitPlacement(child);
          const initial = await readSnapshot(child);
          if (initial.nativeSessionId !== nativeId || !isDeepStrictEqual(initial.branch.slice(0, prefix.length), prefix)) {
            throw new HttpError(409, "conversation_changed", "child did not load the requested conversation identity and prefix");
          }
          for (const command of [
            { type: "set_model", provider: settings.model.provider, modelId: settings.model.id },
            ...(settings.contextTokens === null ? [] : [{ type: "set_context_window", provider: settings.model.provider,
              modelId: settings.model.id, tokens: settings.contextTokens }]),
            { type: "set_thinking_level", level: settings.thinkingLevel },
            { type: "set_auto_compaction", enabled: settings.autoCompactionEnabled },
            { type: "set_steering_mode", mode: settings.steeringMode },
            { type: "set_follow_up_mode", mode: settings.followUpMode },
          ]) {
            const result = await child.sendCommand(command, RESTORE_SETTINGS);
            if (!result.success) throw new HttpError(409, "settings_restore_failed", "Pi rejected restoring conversation settings; source was not stopped");
          }
          await restoreMode(child, "auto", auto);
          await restoreMode(child, "fast", fast);
          const loaded = await readSnapshot(child);
          if (!isDeepStrictEqual(conversationSettings(loaded.state), settings)) throw new HttpError(409, "settings_restore_failed", "Pi did not preserve conversation settings; source was not stopped");
          const childRevision = child.revision;
          // Extensions may append startup metadata, but cannot replace or trim the prefix.
          if (loaded.nativeSessionId !== nativeId || !isDeepStrictEqual(loaded.branch.slice(0, prefix.length), prefix)
            || loaded.branch.slice(prefix.length).some((entry) => !["session_info", "model_change", "thinking_level_change", "custom", "label"].includes(entry.type))) {
            throw new HttpError(409, "conversation_changed", "child did not load the requested conversation prefix");
          }
          const current = await readSnapshot(session);
          if (shuttingDown || revision !== session.revision || current.nativeSessionId !== snapshot.nativeSessionId
            || !isDeepStrictEqual(current.data, snapshot.data) || !isDeepStrictEqual(conversationSettings(current.state), settings)
            || child.status !== "running" || child.pendingUi.size || child.agentBusy || child.revision !== childRevision) {
            throw new HttpError(409, "conversation_changed", "source or child changed while preparing conversation");
          }
          if (body.action === "revert") {
            session.conversationReplacing = true;
            session.publish({ type: "supervisor", event: "conversation_replacing", sessionId: session.id,
              previousNativeSessionId: snapshot.nativeSessionId, nativeSessionId: nativeId });
            await session.stop("conversation_replaced");
            if (!session.exit) throw new HttpError(502, "stop_failed", "source did not exit; replacement was not activated");
            if (shuttingDown || child.status !== "running" || child.pendingUi.size || child.agentBusy || child.revision !== childRevision) throw new HttpError(409, "conversation_changed", "replacement is no longer ready; original history is retained");
            const startupEvents = child.events.records.map((event) => JSON.parse(event.data));
            // Keep cursors monotonic, but never replay the abandoned transcript
            // or share a ring with stdout still draining from the old process.
            child.events = new EventRing(config.limits.maxEvents, config.limits.maxEventBytes);
            child.events.nextId = session.events.nextId;
            child.createdAt = session.createdAt;
            for (const event of startupEvents) child.publish(event);
          }
          child.conversationLocked = false;
          if (session.id === child.id) session.evidence?.dispose();
          publishSession(child);
          committed = true;
          child.publish({ type: "supervisor", event: "conversation_changed", action: body.action,
            sessionId: child.id, nativeSessionId: nativeId, previousNativeSessionId: snapshot.nativeSessionId, sourceSessionId: session.id });
          return json(response, 200, { session: child.metadata(), draft });
        } finally {
          if (child && !committed) await child.stop("startup_failed");
          // A child that has not actually exited still owns its native ID and
          // capacity, even if the bounded shutdown wait expired.
          if (!child || committed || child.exit) {
            preparing.delete(child);
            if (reservation) creating.delete(reservation);
          }
          if (sourceReservation) conversationSources.delete(sourceReservation);
          if (session.conversationReplacing) {
            session.conversationReplacing = false;
            if (!committed) session.publish({ type: "supervisor", event: "conversation_replace_failed", sessionId: session.id, nativeSessionId: session.nativeSessionId });
          }
          session.conversationLocked = false;
        }
      }
      if (!action && request.method === "GET") {
        authenticate(request, config, "sessions:read");
        session.touch();
        return json(response, 200, { session: session.metadata(true) });
      }
      if (!action && request.method === "DELETE") {
        authenticate(request, config, "sessions:delete");
        if (session.conversationLocked) throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
        await session.stop("explicit_end");
        if (!session.exit) throw new HttpError(502, "stop_failed", "Pi has not exited; session ownership is retained");
        try { await archiveHistory(session.profile, session.nativeSessionId); }
        catch { throw new HttpError(502, "archive_failed", "Pi has stopped, but archiving failed; session ownership is retained so ending can be retried"); }
        session.evidence?.dispose();
        sessions.delete(session.id);
        response.statusCode = 204;
        return response.end();
      }
      if (action === "downloads" && request.method === "POST") {
        authenticate(request, config, "sessions:read");
        authenticate(request, config, "sessions:write");
        const child = session.child, nativeSessionId = session.nativeSessionId;
        const validate = () => {
          if (!request.headers["x-pi-session-id"]) throw new HttpError(400, "invalid_session_precondition", "X-Pi-Session-Id is required for downloads");
          checkNativePrecondition(request, session, sessions.get(session.id));
          if (session.child !== child || session.nativeSessionId !== nativeSessionId) throw new HttpError(409, "conversation_stale", "native session changed; refresh before downloading");
          if (session.status !== "running") throw new HttpError(409, "session_not_running", "session is not running");
          if (session.conversationLocked) throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
          if (!session.profile.allowedCommands.has("prompt")) throw new HttpError(403, "command_forbidden", "downloads require allowed command prompt");
        };
        validate();
        const body = await readJson(request, Math.min(config.limits.maxBodyBytes, 16 * 1024));
        validate();
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.path !== "string") {
          throw new HttpError(400, "invalid_download", "Download requires exactly {path: string}");
        }
        const output = body.path.startsWith(`${SANDBOX_OUTPUT_PATH}/`) ? session.outputs : undefined;
        output?.validate(nativeSessionId);
        let result;
        try { result = await readWorkspaceDownload(output ? SANDBOX_OUTPUT_PATH : session.profile.cwd, body.path, output); }
        catch (error) {
          if (error instanceof DownloadError) throw new HttpError(error.status, error.code, error.message);
          throw new HttpError(503, "download_unavailable", "Secure workspace downloads are unavailable");
        }
        // No headers or bytes are sent until the complete bounded read and a
        // second identity/lifecycle check have succeeded.
        validate();
        output?.validate(nativeSessionId);
        session.touch();
        return json(response, 200, { ...result, nativeSessionId });
      }
      if (action === "uploads" && request.method === "POST") {
        authenticate(request, config, "sessions:write");
        const validate = () => {
          if (!request.headers["x-pi-session-id"]) throw new HttpError(400, "invalid_session_precondition", "X-Pi-Session-Id is required for uploads");
          checkNativePrecondition(request, session, sessions.get(session.id));
          if (session.status !== "running") throw new HttpError(409, "session_not_running", "session is not running");
          if (session.conversationLocked) throw new HttpError(409, "conversation_locked", "conversation operation is in progress");
          if (!session.profile.allowedCommands.has("prompt")) throw new HttpError(403, "command_forbidden", "uploads require allowed command prompt");
        };
        validate();
        const body = await readJson(request, Math.min(config.limits.maxBodyBytes, 7 * 1024 * 1024));
        validate();
        if (!body || Array.isArray(body) || Object.keys(body).some((key) => !["profile", "data"].includes(key))
          || body.profile !== session.profileName || typeof body.data !== "string"
          || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.data)) {
          throw new HttpError(400, "invalid_upload", "upload requires the session profile and canonical base64 data; filenames and paths are not accepted");
        }
        const bytes = Buffer.from(body.data, "base64");
        if (bytes.toString("base64") !== body.data) throw new HttpError(400, "invalid_upload", "invalid base64 data");
        if (bytes.length > 5 * 1024 * 1024) throw new HttpError(413, "upload_too_large", "upload exceeds 5 MiB");
        session.uploadBytes ??= 0; session.uploadCount ??= 0;
        if (session.uploadBytes + bytes.length > 50 * 1024 * 1024 || session.uploadCount >= 100) throw new HttpError(413, "upload_quota", "session upload quota exceeded (50 MiB / 100 files)");
        // Reserve before filesystem awaits so concurrent requests cannot bypass quotas.
        session.uploadBytes += bytes.length; session.uploadCount++;
        let directory;
        try {
          // mkdtemp creates a private 0700 directory; never use client path components.
          session.uploads?.validate(session.nativeSessionId);
          directory = await mkdtemp(join(session.uploads?.path ?? tmpdir(), "pi-upload-"));
          const path = join(directory, "file");
          await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
          validate();
          session.uploads?.validate(session.nativeSessionId);
          session.touch();
          return json(response, 201, { path, size: bytes.length, nativeSessionId: session.nativeSessionId });
        } catch (error) {
          session.uploadBytes -= bytes.length; session.uploadCount--;
          if (directory) await rm(directory, { recursive: true, force: true });
          throw error;
        }
      }
      if (action === "auto" && request.method === "POST") {
        authenticate(request, config, "sessions:write");
        const body = await readJson(request, config.limits.maxBodyBytes);
        checkNativePrecondition(request, session, sessions.get(session.id));
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") {
          throw new HttpError(400, "invalid_auto_mode", "expected exactly {enabled: boolean}");
        }
        if (!session.autoMode || (body.enabled && !session.autoMode.available)) throw new HttpError(409, "auto_mode_unavailable", "session auto mode is unavailable");
        if (session.autoModeChanging) throw new HttpError(409, "auto_mode_busy", "an auto mode change is already in progress");
        session.autoModeChanging = true;
        try {
          // An extension command, not an LLM prompt: the policy extension must
          // have announced support first. Normal RPC allowlists still apply.
          const result = await session.sendCommand({ type: "prompt", message: body.enabled ? "/auto on" : "/auto off" });
          if (!result.success || session.autoMode?.enabled !== body.enabled) throw new HttpError(409, "auto_mode_unchanged", "auto mode change was not confirmed by the policy extension");
          return json(response, 200, { autoMode: session.autoMode });
        } finally { session.autoModeChanging = false; }
      }
      if (action === "rpc" && request.method === "POST") {
        const command = await readJson(request, config.limits.maxBodyBytes);
        const requiredScope = command && typeof command === "object" && READ_COMMANDS.has(command.type)
          ? "sessions:read"
          : "sessions:write";
        authenticate(request, config, requiredScope);
        if (requiredScope === "sessions:write") checkNativePrecondition(request, session, sessions.get(session.id));
        const result = await session.sendCommand(command);
        return json(response, 200, result);
      }
      if (action === "ui" && request.method === "POST") {
        authenticate(request, config, "sessions:write");
        const body = await readJson(request, config.limits.maxBodyBytes);
        checkNativePrecondition(request, session, sessions.get(session.id));
        session.respondUi(body);
        return json(response, 202, { accepted: true });
      }
      if (action === "events" && request.method === "GET") {
        authenticate(request, config, "sessions:read");
        const afterId = parseAfterId(request, url);
        if (session.clients.size >= config.limits.maxSseClients) {
          throw new HttpError(429, "too_many_streams", "too many event streams are open for this session");
        }
        response.statusCode = 200;
        response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        response.setHeader("Connection", "keep-alive");
        response.setHeader("X-Accel-Buffering", "no");
        response.flushHeaders();
        session.addSseClient(response, afterId);
        return;
      }
      throw new HttpError(405, "method_not_allowed", "method not allowed");
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const code = error instanceof HttpError ? error.code : "internal_error";
      if (status === 401) response.setHeader("WWW-Authenticate", 'Bearer realm="pi-rpc-runtime"');
      json(response, status, { error: { code, message: status === 500 ? "internal server error" : error.message } });
    }
  });

  server.requestTimeout = config.limits.requestTimeoutMs;
  server.headersTimeout = Math.min(config.limits.requestTimeoutMs, 60_000);
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 1_000;

  const cleanupTimer = setInterval(() => {
    if (restoring) return;
    const cutoff = now() - config.limits.idleTimeoutMs;
    for (const [id, session] of sessions) {
      // Silence is not idleness: a tool (e.g. sleep), retry, compaction, or
      // approval may remain quiet after the browser disconnects. RPC responses
      // acknowledge commands before the agent finishes, so pending is not enough.
      const activeWork = session.status === "running"
        && (session.agentBusy || session.agentCompacting || session.compactRpc?.status === "pending"
          || session.promptRpc?.status === "pending" || session.pendingUi.size > 0 || session.browserPending > 0);
      if (!activeWork && !session.evidence?.retained() && !session.conversationLocked && session.clients.size === 0 && session.pending.size === 0 && session.lastActivityAt < cutoff) {
        session.stop("idle_cleanup").then(() => {
          if (session.exit && sessions.get(id) === session && !session.conversationLocked) sessions.delete(id);
        }).catch(() => {});
      }
    }
  }, config.limits.cleanupIntervalMs);
  cleanupTimer.unref?.();
  const retentionTimer = config.retention.enable && setInterval(runRetention, config.retention.cleanupIntervalHours * 3_600_000);
  if (retentionTimer) retentionTimer.unref?.();

  let codexBridge;
  async function listen() {
    if (server.listening) return server.address();
    if (sandbox.enable && dependencies.codexAuth) {
      codexBridge ??= await serveCodexAuth(dependencies.codexAuth);
      sandbox.codexAuthSocket = codexBridge.path;
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    // Bind first so a second supervisor cannot spawn duplicates on a busy port.
    if (runtimeConfig.piRpcApi.restoreSessions !== undefined) await restoreLiveSessions();
    return server.address();
  }

  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      shuttingDown = true;
      clearInterval(cleanupTimer);
      if (retentionTimer) clearInterval(retentionTimer);
      for (const session of sessions.values()) {
        const clients = [...session.clients];
        session.clients.clear();
        for (const client of clients) client.end();
      }
      const forceClose = setTimeout(() => server.closeAllConnections(), config.limits.shutdownGraceMs + config.limits.killGraceMs + 1_000);
      forceClose.unref?.();
      const closeServer = server.listening
        ? new Promise((resolve) => server.close(resolve))
        : Promise.resolve();
      await Promise.allSettled([...sessions.values(), ...preparing].map((session) => session.stop("runtime_shutdown")));
      await closeServer;
      await sweeping;
      history.close();
      for (const session of sessions.values()) session.evidence?.dispose();
      postBroker?.close();
      await codexBridge?.close();
      clearTimeout(forceClose);
      sessions.clear();
    })();
    return closePromise;
  }

  return { config, server, sessions, listen, close, runRetention };
}

export const internals = { parentTasks, readSubagentHistory, attachLfJsonReader, HARD_FORBIDDEN_COMMANDS, discoverWorkspaceProfiles, PROFILE_NAME_RE };
