import { mkdirSync, mkdtempSync, realpathSync, rmSync, statfsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { nixBuildStoreMounts, privateNixEnvironment } from "./nix-builds.mjs";

// This is filesystem/process isolation, not a network or credential boundary:
// networking is inherited, private auth/config copies remain readable by the agent,
// and explicitly configured extra mounts are trusted administrator grants.
// Do not expose the agent directory (sessions, extensions, caches, etc.). Skills
// are deliberately opt-in via readOnlyPaths: they can contain arbitrary code and
// symlinks into unrelated private directories.
const optionalReadOnly = [
  "/nix/store", "/bin", "/usr", "/lib", "/lib64", "/sbin",
  "/etc/ssl/certs", "/etc/ssl/cert.pem", "/etc/pki/tls/certs",
  "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf",
  "/etc/passwd", "/etc/group", "/etc/localtime",
  "/etc/pi", "/etc/agentbox",
];
export const SANDBOX_OUTPUT_PATH = "/mnt/data";
const managedGitConfig = "/home/agent/.gitconfig";
const forwardedAgentSocket = "/run/pi-ssh-agent.sock";
const forwardedKnownHosts = "/home/agent/.ssh/known_hosts";

// Mount only the managed file, never its containing home or symlink target's
// directory. Missing configuration is valid; other errors must fail closed.
export function managedGitConfigMount({ realpath = realpathSync, stat = statSync } = {}) {
  let target;
  try { target = realpath(managedGitConfig); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
  if (!stat(target).isFile() || ["/proc", "/dev", "/sys"].some((root) => target === root || target.startsWith(`${root}/`))) {
    throw new Error("sandbox managed Git config must be a regular non-device file");
  }
  return ["--ro-bind", target, managedGitConfig];
}

const agentHome = "/home/agent/.pi/agent";
const seedDir = "/run/pi-seed";
const configNames = ["auth.json", "settings.json", "models.json"];
// Executed only AFTER entering bwrap. Tools are absolute trusted package paths,
// never resolved via a profile-controlled PATH. Each invocation gets fresh copies;
// Changes to copies are lost on exit. Packaged OAuth providers and explicit defaults
// use separate supervisor-owned bridges, not writes back from these copies.
// Bubblewrap keeps inherited descriptors; it has no --preserve-fds. Close extras
// inside this trusted bootstrap so only stdio and explicit broker bridges remain.
const bootstrap = `seed=$1; agent=$2; tools=$3; keep_bridge=$4; nix_store=$5; keep_post=$6; keep_defaults=$7; shift 7
export PI_CODING_AGENT_DIR="$agent"
umask 077
if [ -n "$nix_store" ]; then
  "$tools/mkdir" -p /nix/var/nix /nix/var/log/nix /run/pi-nix-conf
  "$nix_store" --load-db < /etc/agentbox/nix-builds/registration
  "$tools/mkdir" -p /nix/var/nix/gcroots/image
  while IFS= read -r path; do
    "$tools/ln" -s -- "$path" "/nix/var/nix/gcroots/image/\${path##*/}"
  done < /etc/agentbox/nix-builds/store-paths
fi
"$tools/mkdir" -p -- "$agent"
# Copy only the immutable image seed. Never share writable compiled code
# between profiles, and never rely on an inherited cache path for this copy.
if [ -d /etc/agentbox/pi-jiti ] && [ ! -e /home/agent/.cache/pi ]; then
  "$tools/mkdir" -p /home/agent/.cache/pi
  "$tools/cp" -R --no-preserve=mode /etc/agentbox/pi-jiti /home/agent/.cache/pi/jiti
fi
for name in auth.json settings.json models.json models-store.json; do
  if [ -f "$seed/$name" ]; then
    "$tools/cp" -- "$seed/$name" "$agent/$name"
    "$tools/chmod" 600 -- "$agent/$name"
  fi
done
for fd in /proc/self/fd/*; do
  n=\${fd##*/}
  case "$n" in
    0|1|2) ;;
    3) [ "$keep_bridge" = 1 ] || eval "exec $n>&-" 2>/dev/null || : ;;
    5) [ "$keep_post" = 1 ] || eval "exec $n>&-" 2>/dev/null || : ;;
    6) [ "$keep_defaults" = 1 ] || eval "exec $n>&-" 2>/dev/null || : ;;
    [0-9]*) eval "exec $n>&-" 2>/dev/null || : ;;
  esac
done
exec "$@"`;

function trustedBootstrapPath(path, label, fallbacks) {
  absolute(path, label);
  if (!fallbacks.includes(path) && !path.startsWith("/nix/store/")) {
    throw new Error(`sandbox ${label} must be an immutable store path or standard system fallback`);
  }
  return path;
}
const broadPaths = new Set([
  "/", "/root", "/etc", "/nix", "/usr", "/bin", "/sbin", "/lib", "/lib64",
  "/workspace", "/home", "/home/agent", "/home/agent/.pi",
  "/home/agent/.pi/agent", "/home/agent/.pi/agent/sessions", "/sessions",
  "/tmp", "/run", "/var", "/var/lib", "/mnt", "/media", "/opt", "/srv",
]);
const contains = (parent, child) => parent === child || child.startsWith(`${parent}/`);
const overlaps = (a, b) => contains(a, b) || contains(b, a);

function absolute(path, label) {
  if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path || path.includes("\0")) {
    throw new Error(`sandbox ${label} must be an absolute normalized path`);
  }
  return path;
}

function canonical(path, label) {
  absolute(path, label);
  const resolved = realpathSync(path); // Missing required paths fail closed; never create host paths here.
  if (resolved !== path) throw new Error(`sandbox ${label} must be canonical (resolved path: ${resolved})`);
  return path;
}

function restricted(path, label) {
  if (broadPaths.has(path) || overlaps(path, "/run/agentbox-resources") || overlaps(path, SANDBOX_OUTPUT_PATH) || overlaps(path, forwardedAgentSocket) || overlaps(path, "/home/agent/.ssh") || overlaps(path, managedGitConfig) || path.startsWith(`${managedGitConfig}.`) || overlaps(path, seedDir) || configNames.some((name) => overlaps(path, `${agentHome}/${name}`) || path.startsWith(`${agentHome}/${name}.`)) || ["/proc", "/dev", "/sys", "/etc", "/nix", "/usr", "/bin", "/sbin", "/lib", "/lib64"].some((root) => contains(root, path))) {
    throw new Error(`sandbox ${label} is too broad or reserved: ${path}`);
  }
}

// Keep credentials, Pi settings and SSH material on the private home tmpfs.
// Only build scratch space is disk-backed. Never reuse writable tool caches
// across RPC children, even when resuming the same conversation.
const diskPaths = [
  "/tmp", "/home/agent/.cache", "/home/agent/.gradle", "/home/agent/.cargo",
  "/home/agent/.rustup", "/home/agent/.m2", "/home/agent/.npm", "/home/agent/.bun",
  "/home/agent/.konan", "/home/agent/.kotlin", "/home/agent/.local/share/pnpm",
  // Nix can use a user-local store when the system store is read-only.
  "/home/agent/.local/share/nix",
];

export function spawnWithSessionCaches(sandbox, start, base = "/var/tmp") {
  if (!sandbox?.enable || !sandbox.diskCaches) return start();
  const parent = realpathSync(base);
  if ([0x01021994, 0x858458f6].includes(statfsSync(parent).type)) {
    throw new Error("Pi session caches require disk-backed storage");
  }
  const root = mkdtempSync(`${parent}/pi-build-`);
  try {
    const mounts = diskPaths.map((destination, index) => {
      const source = `${root}/${index}`;
      mkdirSync(source, { mode: 0o700 });
      return [source, destination];
    });
    const child = start(mounts);
    // close also fires after an asynchronous spawn error. Large cache trees
    // must be removed off the event loop so other sessions remain responsive.
    child.once("close", () => {
      rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
        console.error("Pi session cache cleanup failed", error.code);
      });
    });
    return child;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export function validateHistoryRoot(cwd, root) {
  canonical(root, "profile.sessionDir");
  restricted(root, "profile.sessionDir");
  if (!statSync(root).isDirectory()) throw new Error("sandbox profile.sessionDir must be a directory");
  if (overlaps(cwd, root)) throw new Error("sandbox cwd and sessionDir must not overlap");
}

/** Build argv only. Failure to validate or to start bwrap must never launch Pi directly.
 * cwd/sessionDir and explicit mounts must already exist and be canonical. Rejecting
 * symlinked project paths avoids granting a different tree than the runtime's cwd.
 * As with all pathname-based mounts, trusted host administrators must not rename
 * or replace these directories between validation and exec (TOCTOU).
 */
export function buildSandboxLaunch({ executable, args, profile, sandbox, history, outputDir, browserRpcFd, postRpcFd, defaultsRpcFd, seedCatalog }, { nixStoreMounts = nixBuildStoreMounts, cacheMounts } = {}) {
  // Never accept arbitrary descriptor ranges: fd 3 is the sole private bridge.
  if (browserRpcFd !== undefined && browserRpcFd !== 3) throw new Error("sandbox browserRpcFd must be 3");
  if (postRpcFd !== undefined && postRpcFd !== 5) throw new Error("sandbox postRpcFd must be 5");
  if (postRpcFd === 5 && !sandbox?.enable) throw new Error("sandbox messaging bridge requires filesystem isolation");
  if (defaultsRpcFd !== undefined && defaultsRpcFd !== 6) throw new Error("sandbox defaultsRpcFd must be 6");
  if (defaultsRpcFd === 6 && !sandbox?.enable) throw new Error("sandbox defaults bridge requires filesystem isolation");
  if (profile?.sshAgentForwarding !== undefined && typeof profile.sshAgentForwarding !== "boolean") {
    throw new Error("sandbox profile.sshAgentForwarding must be a boolean");
  }
  if (profile?.sshAgentForwarding && !sandbox?.enable) throw new Error("SSH agent forwarding requires the filesystem sandbox");
  if (sandbox?.nixBuilds !== undefined && typeof sandbox.nixBuilds !== "boolean") throw new Error("sandbox nixBuilds must be a boolean");
  if (sandbox?.nixBuilds && !sandbox.enable) throw new Error("sandbox nixBuilds requires filesystem sandboxing");
  if (outputDir !== undefined && !sandbox?.enable) throw new Error("sandbox output requires filesystem isolation");
  if (!sandbox?.enable) return { executable, args };
  if (process.platform !== "linux") throw new Error("Pi RPC sandbox requires Linux bubblewrap");
  absolute(sandbox.executable, "executable");
  const shell = trustedBootstrapPath(process.env.PI_RPC_SANDBOX_SHELL ?? "/bin/sh", "bootstrap shell", ["/bin/sh"]);
  const tools = trustedBootstrapPath(process.env.PI_RPC_SANDBOX_COREUTILS ?? "/bin", "bootstrap coreutils", ["/bin", "/usr/bin"]);
  const cwd = canonical(profile?.cwd, "profile.cwd");
  restricted(cwd, "profile.cwd");
  if (!statSync(cwd).isDirectory()) throw new Error("sandbox profile.cwd must be a directory");
  const sessionDir = profile.sessionDir;
  validateHistoryRoot(cwd, sessionDir);

  const readOnly = sandbox.readOnlyPaths ?? [];
  const readWrite = sandbox.readWritePaths ?? [];
  if (!Array.isArray(readOnly) || !Array.isArray(readWrite)) throw new Error("sandbox extra paths must be arrays");
  const extras = [...readOnly.map((path) => ["--ro-bind", path]), ...readWrite.map((path) => ["--bind", path])];
  // Only the supervisor can remap a source. Validate it like any writable
  // extra, and reserve its guest destination against overlapping grants.
  if (outputDir !== undefined) extras.push(["--bind", outputDir, SANDBOX_OUTPUT_PATH]);
  for (const [flag, path] of extras) {
    canonical(path, "extra path");
    restricted(path, "extra path");
    if (contains(agentHome, path) && !(flag === "--ro-bind" && contains(`${agentHome}/skills`, path))) {
      throw new Error("sandbox extra agent-home mounts are restricted to read-only skills");
    }
    if (overlaps(path, cwd) || overlaps(path, sessionDir)) {
      throw new Error("sandbox extra paths must not overlap cwd or sessionDir");
    }
  }
  for (let i = 0; i < extras.length; i++) {
    for (let j = i + 1; j < extras.length; j++) {
      if (overlaps(extras[i][1], extras[j][1])) throw new Error("sandbox extra paths must not overlap each other");
    }
  }

  if (sandbox.diskCaches && !cacheMounts) throw new Error("missing private Pi cache mounts");
  if (cacheMounts) {
    for (const [, destination] of cacheMounts) {
      if (destination === "/tmp") continue; // Private uploads live under /tmp.
      if ([cwd, sessionDir, ...extras.map(([, path]) => path)].some(path => overlaps(path, destination))) {
        throw new Error("sandbox mount overlaps a private Pi cache");
      }
    }
  }

  const sshArgs = [];
  if (profile.sshAgentForwarding) {
    const socket = canonical(sandbox.sshAgentSocket, "sshAgentSocket");
    const knownHosts = canonical(sandbox.sshKnownHostsPath ?? forwardedKnownHosts, "sshKnownHostsPath");
    for (const path of [socket, knownHosts]) {
      if (["/proc", "/dev", "/sys"].some((root) => contains(root, path)) ||
          [cwd, sessionDir, ...extras.map(([, extra]) => extra)].some((root) => overlaps(root, path))) {
        throw new Error("sandbox SSH sources must be outside project, session, device, and extra mounts");
      }
    }
    for (const path of optionalReadOnly) {
      let target;
      try { target = realpathSync(path); }
      catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
        throw error;
      }
      if (contains(target, socket)) throw new Error("sandbox SSH socket must not be inside shared runtime mounts");
    }
    if (!statSync(socket).isSocket()) throw new Error("sandbox sshAgentSocket must be a Unix socket");
    if (!statSync(knownHosts).isFile()) throw new Error("sandbox sshKnownHostsPath must be a regular file");
    // Read-only mount prevents filesystem mutation, NOT agent protocol operations.
    // Connecting clients can authenticate, sign, list, or remove loaded identities.
    sshArgs.push("--ro-bind", socket, forwardedAgentSocket,
      "--ro-bind", knownHosts, forwardedKnownHosts,
      "--setenv", "SSH_AUTH_SOCK", forwardedAgentSocket);
  }

  // bwrap starts with an empty mount namespace. --dev creates a private minimal
  // device tree, NOT a bind of host /dev. No --unshare-net: networking is out of scope.
  const launchArgs = [
    "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    ...(cacheMounts ? [] : ["--tmpfs", "/tmp"]), "--tmpfs", "/run", "--tmpfs", "/home/agent",
    ...(cacheMounts ?? []).flatMap(([source, destination]) => ["--bind", source, destination]),
    "--proc", "/proc", "--dev", "/dev",
    "--unsetenv", "SSH_AUTH_SOCK",
  ];
  let nixStore = "";
  const bound = new Set();
  if (sandbox.nixBuilds) {
    const projection = nixStoreMounts(); // Missing image seed fails closed.
    nixStore = projection.nixStore;
    launchArgs.push("--tmpfs", "/nix", "--dir", "/nix/store", ...projection.args);
    for (const [name, value] of Object.entries(privateNixEnvironment)) launchArgs.push("--setenv", name, value);
    // Prevent later runtime binds from replacing the private store root.
    // Individual immutable paths not in the seed (e.g. managed config files)
    // can still be mounted by the normal runtime-file rules below.
  }
  const aliases = [];
  for (const path of optionalReadOnly) {
    if (sandbox.nixBuilds && path === "/nix/store") continue;
    let target;
    try { target = realpathSync(path); }
    catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    // Never bind a symlink's target at the alias path: bwrap may otherwise create
    // the destination beneath a read-only mount or leave absolute links dangling.
    // Bind canonical targets, then recreate the public aliases in the empty tree.
    if ((broadPaths.has(target) && target !== path) || target === "/" || ["/proc", "/dev", "/sys"].some((root) => contains(root, target)) ||
        (statSync(target).isDirectory() && target !== path && !["/nix/store", "/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc"].some((root) => contains(root, target)))) {
      throw new Error(`sandbox unsafe runtime mount target: ${path}`);
    }
    if (overlaps(target, cwd) || overlaps(target, sessionDir) || extras.some(([, extra]) => overlaps(target, extra))) {
      throw new Error(`sandbox runtime mount overlaps writable/extra path: ${path}`);
    }
    if (![...bound].some((root) => contains(root, target))) {
      launchArgs.push("--ro-bind", target, target);
      bound.add(target);
    }
    if (path !== target) aliases.push([target, path]);
  }
  for (const [target, path] of aliases) {
    // An enclosing canonical bind already contains its original symlink.
    if (![...bound].some((root) => contains(root, path))) launchArgs.push("--symlink", target, path);
  }
  // Seed mounts are files at private /run paths, never binds at Pi's final paths.
  // Do not mount their canonical host locations: that could expose other host
  // credentials via aliases or collide with the writable private agent directory.
  for (const name of configNames) {
    let target;
    try { target = realpathSync(`${agentHome}/${name}`); }
    catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    if (!statSync(target).isFile() || ["/proc", "/dev", "/sys"].some((root) => contains(root, target))) {
      throw new Error(`sandbox config seed must be a regular non-device file: ${name}`);
    }
    launchArgs.push("--ro-bind", target, `${seedDir}/${name}`);
  }
  if (sandbox.oauthSocket) {
    const socket = canonical(sandbox.oauthSocket, "OAuth socket");
    if (!statSync(socket).isSocket()) throw new Error("OAuth bridge must be a Unix socket");
    // Keep the original wire path and environment variable for existing clients.
    const destination = `${seedDir}/codex.sock`;
    launchArgs.push("--ro-bind", socket, destination, "--setenv", "PI_RPC_CODEX_AUTH_SOCKET", destination);
  }
  // This is a supervisor-owned public snapshot, NOT another host config mount.
  if (seedCatalog) launchArgs.push("--file", "7", `${seedDir}/models-store.json`);
  launchArgs.push(...managedGitConfigMount(), ...sshArgs);
  // Never mount the profile history root. The mountpoints themselves live in
  // private storage; Pi writes the native file in place and tasks get a separate
  // directory, so even a task-created symlink cannot redirect the parent bind.
  launchArgs.push("--bind", cwd, cwd, "--dir", sessionDir);
  if (history) {
    const file = canonical(history.file, "session file"), root = dirname(file);
    validateHistoryRoot(cwd, root);
    const tasks = canonical(history.tasks, "task directory"), info = statSync(file);
    if (![sessionDir, ...(profile.extraSessionDirs ?? [])].includes(root)
      || !/^[0-9a-f-]{36}$/i.test(history.id) || !file.endsWith(`${history.id}.jsonl`)
      || tasks !== join(root, ".families", history.id.toLowerCase())
      || !info.isFile() || info.nlink !== 1 || !statSync(tasks).isDirectory()
      || extras.some(([, path]) => overlaps(root, path))) {
      throw new Error("invalid isolated session storage");
    }
    launchArgs.push("--bind", file, join(sessionDir, basename(file)), "--bind", tasks, join(sessionDir, ".tasks"));
  }
  for (const [flag, path, destination = path] of extras) launchArgs.push(flag, path, destination);
  // -p prevents BASH_ENV/ENV and imported shell functions from running before
  // this trusted bootstrap, even if configured child environment contains them.
  launchArgs.push(
    "--chdir", cwd, "--", shell, "-peu", "-c", bootstrap, "pi-rpc-sandbox-bootstrap",
    seedDir, agentHome, tools, browserRpcFd === 3 ? "1" : "0", nixStore, postRpcFd === 5 ? "1" : "0", defaultsRpcFd === 6 ? "1" : "0", executable, ...args,
  );
  if (sandbox.nixBuilds) {
    // Image closures can exceed execve's argv limit. Feed NUL-delimited argv
    // over a parent-owned pipe, never an agent-writable argument file. fd 3
    // remains exclusively the browser bridge; bootstrap closes other extras.
    if (launchArgs.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
      throw new Error("sandbox arguments must be NUL-free strings");
    }
    // Bubblewrap's --args parser accepts OPTIONS only; the command must stay
    // in outer argv. Its 9000-argument limit also includes argument-file entries.
    if (launchArgs.length + 3 > 9000) throw new Error("sandbox Nix image closure exceeds Bubblewrap's 9000-argument limit; use a smaller image");
    const commandIndex = launchArgs.indexOf("--");
    return {
      executable: sandbox.executable,
      args: ["--args", "4", ...launchArgs.slice(commandIndex)],
      argumentData: Buffer.from(`${launchArgs.slice(0, commandIndex).join("\0")}\0`),
    };
  }
  return { executable: sandbox.executable, args: launchArgs };
}
