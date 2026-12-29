import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createSocketServer } from "node:net";
import { buildSandboxLaunch, managedGitConfigMount, spawnWithSessionCaches } from "../sandbox.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const sessionDir = join(root, "sessions-project");
  for (const dir of [cwd, sessionDir, join(root, "sibling"), join(root, "extra-ro"), join(root, "extra-rw")]) mkdirSync(dir);
  const id = "00000000-0000-4000-8000-000000000001";
  const file = join(sessionDir, `${id}.jsonl`), tasks = join(sessionDir, ".families", id);
  mkdirSync(tasks, { recursive: true });
  writeFileSync(file, "own");
  writeFileSync(join(sessionDir, "other.jsonl"), "sibling");
  return { root, history: { id, file, tasks }, profile: { cwd, sessionDir }, sandbox: { enable: true, executable: "/nonexistent/bwrap", readOnlyPaths: [], readWritePaths: [] }, executable: "/bin/sh", args: ["-c", "true"] };
}
const enabledTest = process.platform === "linux" ? test : test.skip;
function mounts(args, flag) {
  return args.flatMap((arg, index) => arg === flag ? [[args[index + 1], args[index + 2]]] : []);
}

test("disabled sandbox preserves command and argv references without probing paths", () => {
  const args = ["--rpc", "$(never executed)"];
  for (const sandbox of [undefined, { enable: false, executable: "relative" }]) {
    const result = buildSandboxLaunch({ executable: "pi", args, sandbox });
    assert.equal(result.executable, "pi");
    assert.equal(result.args, args);
  }
});

test("enabled sandbox refuses unsupported platforms", { skip: process.platform === "linux" }, () => {
  assert.throws(() => buildSandboxLaunch({ sandbox: { enable: true } }), /requires Linux/);
});

enabledTest("output mount follows writable source restrictions and cannot alias another mount", (t) => {
  const input = fixture(t);
  const outputDir = join(input.root, "extra-rw");
  const result = buildSandboxLaunch({ ...input, outputDir });
  assert.deepEqual(mounts(result.args, "--bind").at(-1), [outputDir, "/mnt/data"]);
  assert.throws(() => buildSandboxLaunch({ ...input, outputDir, sandbox: { enable: false } }), /requires filesystem isolation/);
  assert.throws(() => buildSandboxLaunch({ ...input, outputDir: input.profile.cwd }), /overlap/);
  assert.throws(() => buildSandboxLaunch({ ...input, outputDir, sandbox: { ...input.sandbox, readOnlyPaths: [outputDir] } }), /overlap/);
});

enabledTest("isolates the history root, exposing only the parent file and its own task directory", (t) => {
  const input = fixture(t);
  const result = buildSandboxLaunch(input);
  assert.equal(result.executable, input.sandbox.executable);
  for (const flag of ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session"]) assert.ok(result.args.includes(flag));
  // Keep the exact clone signature in security/seccomp/browser-rpc.nix valid.
  assert.deepEqual(result.args.filter((arg) => arg.startsWith("--unshare-")),
    ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts"]);
  const { file, tasks } = input.history;
  assert.deepEqual(mounts(result.args, "--bind"), [[input.profile.cwd, input.profile.cwd], [file, file], [tasks, join(input.profile.sessionDir, ".tasks")]]);
  assert.throws(() => buildSandboxLaunch({ ...input, history: { ...input.history, tasks: input.profile.sessionDir } }), /invalid isolated/);
  assert.throws(() => buildSandboxLaunch({ ...input, history: { ...input.history, file: join(input.profile.sessionDir, "other.jsonl") } }), /invalid isolated/);
  assert.deepEqual(mounts(result.args, "--tmpfs").map(([path]) => path), ["/tmp", "/run", "/home/agent"]);
  assert.ok(result.args.includes("--proc"));
  assert.ok(result.args.includes("--dev"));
  const ro = mounts(result.args, "--ro-bind");
  for (const [source, destination] of ro) {
    assert.equal(source, realpathSync(source));
    if (destination.startsWith("/run/pi-seed/")) {
      assert.ok(["auth.json", "settings.json", "models.json"].includes(destination.split("/").at(-1)));
    } else if (destination !== "/home/agent/.gitconfig") assert.equal(source, destination);
    assert.ok(!["/", "/workspace", "/home", "/home/agent", "/home/agent/.pi/agent", "/home/agent/.pi/agent/sessions"].includes(source));
  }
  const command = result.args.slice(result.args.indexOf("--") + 1);
  assert.equal(command[0], process.env.PI_RPC_SANDBOX_SHELL ?? "/bin/sh");
  assert.deepEqual(command.slice(-3), ["/bin/sh", "-c", "true"]);
  assert.deepEqual(command.slice(5, 9), ["/run/pi-seed", "/home/agent/.pi/agent", process.env.PI_RPC_SANDBOX_COREUTILS ?? "/bin", "0"]);
});

test("managed Git identity exposes only its regular config file read-only", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-git-config-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "managed-gitconfig");
  writeFileSync(config, '[user]\n  name = Sandbox Test\n  email = sandbox@example.invalid\n');
  const mount = managedGitConfigMount({ realpath(path) {
    assert.equal(path, "/home/agent/.gitconfig");
    return config; // Also covers a managed file backed by a symlink.
  } });
  assert.deepEqual(mount, ["--ro-bind", config, "/home/agent/.gitconfig"]);
  const identity = spawnSync(process.env.TEST_GIT ?? "git", ["var", "GIT_AUTHOR_IDENT"], {
    cwd: root, encoding: "utf8", env: {
      PATH: process.env.PATH, HOME: root,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: mount[1],
    },
  });
  assert.equal(identity.status, 0, identity.stderr || identity.error?.message);
  assert.match(identity.stdout, /^Sandbox Test <sandbox@example\.invalid> /);
  for (const code of ["ENOENT", "ENOTDIR"]) {
    assert.deepEqual(managedGitConfigMount({ realpath() { throw Object.assign(new Error(code), { code }); } }), []);
  }
  assert.throws(() => managedGitConfigMount({ realpath() { throw Object.assign(new Error("denied"), { code: "EACCES" }); } }), /denied/);
  assert.throws(() => managedGitConfigMount({ realpath: () => root }), /regular non-device file/);
  assert.throws(() => managedGitConfigMount({ realpath: () => "/proc/fake", stat: () => ({ isFile: () => true }) }), /regular non-device file/);
});

async function sshFixture(t) {
  const input = fixture(t);
  const socket = join(input.root, "agent.sock");
  const knownHosts = join(input.root, "known_hosts");
  writeFileSync(knownHosts, "fixture-known-hosts\n");
  const server = createSocketServer((connection) => connection.end("fixture-agent"));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  input.profile.sshAgentForwarding = true;
  input.sandbox.sshAgentSocket = socket;
  input.sandbox.sshKnownHostsPath = knownHosts;
  return input;
}

enabledTest("SSH forwarding exposes only a socket and known_hosts to opted-in profiles", async (t) => {
  const input = await sshFixture(t);
  const { args } = buildSandboxLaunch(input);
  assert.ok(mounts(args, "--ro-bind").some(([source, dest]) => source === input.sandbox.sshAgentSocket && dest === "/run/pi-ssh-agent.sock"));
  assert.ok(mounts(args, "--ro-bind").some(([source, dest]) => source === input.sandbox.sshKnownHostsPath && dest === "/home/agent/.ssh/known_hosts"));
  const envIndex = args.indexOf("--setenv");
  assert.deepEqual(args.slice(envIndex, envIndex + 3), ["--setenv", "SSH_AUTH_SOCK", "/run/pi-ssh-agent.sock"]);
  assert.ok(args.indexOf("--unsetenv") < envIndex);
  for (const [source] of [...mounts(args, "--bind"), ...mounts(args, "--ro-bind")]) {
    assert.ok(![input.root, "/home/agent/.ssh"].includes(source));
  }
  const optedOut = buildSandboxLaunch({ ...input, profile: { ...input.profile, sshAgentForwarding: false } }).args;
  assert.ok(optedOut.includes("--unsetenv"));
  assert.ok(!optedOut.includes("--setenv"));
  assert.ok(!optedOut.includes(input.sandbox.sshAgentSocket));
  assert.ok(!optedOut.includes(input.sandbox.sshKnownHostsPath));
});

enabledTest("SSH forwarding fails closed for missing, aliased, invalid or project-owned sources", async (t) => {
  const input = await sshFixture(t);
  assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { enable: false } }), /requires the filesystem sandbox/);
  for (const key of ["sshAgentSocket", "sshKnownHostsPath"]) {
    for (const value of [...(key === "sshAgentSocket" ? [undefined] : []), "relative", join(input.root, "missing")]) {
      assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, [key]: value } }));
    }
    const alias = join(input.root, `${key}-alias`);
    symlinkSync(input.sandbox[key], alias);
    assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, [key]: alias } }), /canonical/);
  }
  assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, sshAgentSocket: input.sandbox.sshKnownHostsPath } }), /Unix socket/);
  assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, sshKnownHostsPath: join(input.root, "extra-ro") } }), /regular file/);
  const projectTrust = join(input.profile.cwd, "known_hosts");
  writeFileSync(projectTrust, "fixture");
  assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, sshKnownHostsPath: projectTrust } }), /outside project/);
  assert.throws(() => buildSandboxLaunch({ ...input, profile: { ...input.profile, sshAgentForwarding: "true" } }), /must be a boolean/);
});

enabledTest("bubblewrap SSH forwarding connects to only the fixture socket without exposing its directory", { timeout: 10000 }, async (t) => {
  const bwrap = process.env.TEST_BWRAP ?? (process.env.PATH ?? "").split(":")
    .filter((path) => path.startsWith("/"))
    .map((path) => join(path, "bwrap")).find((path) => existsSync(path));
  if (!bwrap) return t.skip("bubblewrap is unavailable (PATH/TEST_BWRAP)");
  const input = await sshFixture(t);
  input.sandbox.executable = bwrap;
  input.executable = process.execPath;
  input.args = ["-e", ""];
  const probe = spawnSync(...launchTuple(input), { encoding: "utf8" });
  if (probe.error?.code === "ENOENT") return t.skip("configured bubblewrap is unavailable");
  if (probe.status !== 0 && /(?:operation not permitted|permission denied|no permissions to create|creating new namespace failed)/i.test(probe.stderr ?? "")) {
    return t.skip("kernel/container disallows bubblewrap user namespaces");
  }
  assert.equal(probe.status, 0, probe.stderr || probe.error?.message);
  input.args = ["-e", `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(process.env.SSH_AUTH_SOCK, '/run/pi-ssh-agent.sock');
    assert.equal(fs.existsSync(process.argv[1]), false);
    assert.deepEqual(fs.readdirSync('/home/agent/.ssh'), ['known_hosts']);
    assert.equal(fs.readFileSync('/home/agent/.ssh/known_hosts', 'utf8'), 'fixture-known-hosts\\n');
    assert.throws(() => fs.writeFileSync('/home/agent/.ssh/known_hosts', 'changed'));
    const connection = require('node:net').createConnection(process.env.SSH_AUTH_SOCK);
    let data = '';
    connection.setTimeout(2000, () => connection.destroy(new Error('fixture timeout')));
    connection.on('data', chunk => { data += chunk; });
    connection.on('end', () => assert.equal(data, 'fixture-agent'));
    connection.on('error', error => { console.error(error.message); process.exitCode = 1; });
  `, input.sandbox.sshAgentSocket];
  const [file, args] = launchTuple(input);
  await new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(); else reject(new Error(`sandbox fixture exited ${code}: ${stderr}`));
    });
  });
  assert.equal(readFileSync(input.sandbox.sshKnownHostsPath, "utf8"), "fixture-known-hosts\n");
});

enabledTest("shell metacharacters remain argv, never shell interpolation", (t) => {
  const input = fixture(t);
  input.executable = "pi; touch /tmp/escaped";
  input.args = ["$(cat /etc/shadow)", "--bind", "/", "--", "a\nb"];
  const result = buildSandboxLaunch(input);
  assert.deepEqual(result.args.slice(-(input.args.length + 1)), [input.executable, ...input.args]);
});

enabledTest("bootstrap uses private writable config copies and never persists refreshes between launches", (t) => {
  const input = fixture(t);
  input.executable = process.env.TEST_BASH ?? "/bin/sh";
  const seed = join(input.root, "seeds");
  mkdirSync(seed);
  for (const name of ["auth.json", "settings.json", "models.json", "models-store.json"]) {
    writeFileSync(join(seed, name), JSON.stringify({ fixture: name }));
    chmodSync(join(seed, name), 0o400);
  }
  const jiti = join(input.root, "image-cache");
  mkdirSync(jiti);
  writeFileSync(join(jiti, "fixture.mjs"), "compiled", { mode: 0o444 });
  const injected = join(input.root, "injected-startup");
  const unexpected = join(input.root, "unexpected-startup-effect");
  writeFileSync(injected, `printf injected > '${unexpected}'\n`);
  for (let iteration = 0; iteration < 2; iteration++) {
    const home = join(input.root, `private-agent-${iteration}`);
    input.args = ["-peu", "-c", `test "$PI_CODING_AGENT_DIR" = "$1"; test ! -e "$1/auth.json.lock"; IFS= read -r initial < "$1/auth.json" || :; test "$initial" = '{"fixture":"auth.json"}'; printf refreshed > "$1/auth.json"; : > "$1/auth.json.lock"; printf changed > "$1/settings.json"; printf changed > "$1/models.json"`, "fixture-bootstrap", home];
    const launch = buildSandboxLaunch(input);
    const command = launch.args.slice(launch.args.indexOf("--") + 1);
    command[3] = command[3].replaceAll("/etc/agentbox/pi-jiti", jiti).replaceAll("/home/agent/.cache", join(home, ".cache"));
    command[5] = seed;
    command[6] = home;
    // Execute ONLY the extracted trusted bootstrap against fixture directories.
    // No real credential source or real /home/agent is accessed by this test.
    const result = spawnSync(command[0], command.slice(1), { encoding: "utf8", env: { PATH: "/nonexistent", BASH_ENV: injected, ENV: injected, PI_CODING_AGENT_DIR: "/should-not-be-used" } });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.ok(!existsSync(unexpected), "bootstrap must not source injected shell startup files");
    assert.equal(readFileSync(join(home, "auth.json"), "utf8"), "refreshed");
    assert.deepEqual(JSON.parse(readFileSync(join(home, "models-store.json"))), { fixture: "models-store.json" });
    writeFileSync(join(home, "models-store.json"), "child-only");
    const compiled = join(home, ".cache/pi/jiti/fixture.mjs");
    assert.equal(readFileSync(compiled, "utf8"), "compiled");
    writeFileSync(compiled, "child-only");
    assert.equal(statSync(join(home, "auth.json")).mode & 0o777, 0o600);
    for (const name of ["auth.json", "settings.json", "models.json"]) assert.deepEqual(JSON.parse(readFileSync(join(seed, name), "utf8")), { fixture: name });
  }
});

enabledTest("bootstrap rejects untrusted shell or tool lookup paths", (t) => {
  const input = fixture(t);
  for (const key of ["PI_RPC_SANDBOX_SHELL", "PI_RPC_SANDBOX_COREUTILS"]) {
    const saved = process.env[key];
    try {
      process.env[key] = join(input.root, "project", "malicious-tool");
      assert.throws(() => buildSandboxLaunch(input), /immutable store path/);
    } finally {
      if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
    }
  }
});

enabledTest("requires an existing, distinct, canonical cwd and session directory", (t) => {
  const input = fixture(t);
  for (const key of ["cwd", "sessionDir"]) {
    for (const path of [undefined, "relative", `${input.profile[key]}/../${key}`, `${input.root}/missing`]) {
      assert.throws(() => buildSandboxLaunch({ ...input, profile: { ...input.profile, [key]: path } }));
    }
    const alias = join(input.root, `${key}-alias`);
    symlinkSync(input.profile[key], alias);
    assert.throws(() => buildSandboxLaunch({ ...input, profile: { ...input.profile, [key]: alias } }), /canonical/);
  }
  assert.throws(() => buildSandboxLaunch({ ...input, profile: { ...input.profile, sessionDir: input.profile.cwd } }), /overlap/);
  const nested = join(input.profile.cwd, "nested");
  mkdirSync(nested);
  assert.throws(() => buildSandboxLaunch({ ...input, profile: { ...input.profile, sessionDir: nested } }), /overlap/);
  const file = join(input.root, "file");
  writeFileSync(file, "fixture");
  assert.throws(() => buildSandboxLaunch({ ...input, profile: { ...input.profile, cwd: file } }), /directory/);
});

enabledTest("rejects broad/reserved mounts, alias escapes, overlaps and missing extra paths", (t) => {
  const input = fixture(t);
  for (const key of ["readOnlyPaths", "readWritePaths"]) {
    for (const path of ["/", "/tmp", "/usr", "/proc", "/dev", "/home/agent/.gitconfig", "/home/agent/.gitconfig.lock", input.root, input.profile.cwd, input.profile.sessionDir, join(input.root, "missing")]) {
      assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, [key]: [path] } }));
    }
    assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, [key]: "not-an-array" } }), /arrays/);
    const alias = join(input.root, `${key}-alias`);
    symlinkSync(input.root, alias);
    assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, [key]: [alias] } }), /canonical/);
  }
  for (const cwd of ["/", "/tmp", "/usr"]) assert.throws(() => buildSandboxLaunch({ ...input, profile: { ...input.profile, cwd } }));
  assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { ...input.sandbox, executable: "bwrap" } }), /absolute/);
});

enabledTest("explicit trusted extra mounts are same-path and do not shadow profile mounts", (t) => {
  const input = fixture(t);
  const ro = join(input.root, "extra-ro");
  const rw = join(input.root, "extra-rw");
  input.sandbox.readOnlyPaths = [ro];
  input.sandbox.readWritePaths = [rw];
  const { args } = buildSandboxLaunch(input);
  assert.ok(mounts(args, "--ro-bind").some(([path, destination]) => path === ro && destination === ro));
  assert.ok(mounts(args, "--bind").some(([path, destination]) => path === rw && destination === rw));
  input.sandbox.readWritePaths = [ro];
  assert.throws(() => buildSandboxLaunch(input), /overlap/);
});

enabledTest("bubblewrap integration: sibling files/symlink escape hidden, project and session writable", (t) => {
  const bwrap = process.env.TEST_BWRAP ?? (process.env.PATH ?? "").split(":")
    .filter((path) => path.startsWith("/"))
    .map((path) => join(path, "bwrap")).find((path) => existsSync(path));
  if (!bwrap) return t.skip("bubblewrap is unavailable (PATH/TEST_BWRAP)");
  const input = fixture(t);
  input.sandbox.executable = bwrap;
  input.executable = process.env.TEST_BASH ?? "/bin/sh";
  const secret = join(input.root, "sibling", "fixture-secret");
  writeFileSync(secret, "test fixture, not a host secret");
  const readonly = join(input.root, "extra-ro");
  writeFileSync(join(readonly, "marker"), "unchanged");
  input.sandbox.readOnlyPaths = [readonly];
  input.outputDir = join(input.root, "extra-rw");
  symlinkSync(join(input.root, "sibling"), join(input.profile.cwd, "escape"));
  // Probe the same launch, not an unrestricted host-root bind. Sandboxed Nix
  // builders often prohibit nested user namespaces even when bwrap is installed.
  const probe = spawnSync(...launchTuple(input), { encoding: "utf8" });
  if (probe.error?.code === "ENOENT") return t.skip("configured bubblewrap is unavailable");
  if (probe.status !== 0 && /(?:operation not permitted|permission denied|no permissions to create|creating new namespace failed)/i.test(probe.stderr ?? "")) {
    return t.skip("kernel/container disallows bubblewrap user namespaces");
  }
  assert.equal(probe.status, 0, probe.stderr || probe.error?.message);
  input.args = ["-peu", "-c", `test ! -e "$1"; test ! -e escape/fixture-secret; test ! -e /dev/sda; printf project > written; test ! -e "$2/other.jsonl"; test ! -e "$2/.families"; printf parent > "$2/${input.history.id}.jsonl"; printf session > "$2/.tasks/written"; ! printf changed > "$3/marker"; test ! -e /home/agent/.ssh
printf output > /mnt/data/written
agent=/home/agent/.pi/agent
test ! -e "$agent/auth.json.lock"
IFS= read -r initial < "$agent/auth.json" || :
test "$initial" = '{"fixture":"auth.json"}'
for name in auth.json settings.json models.json; do printf changed > "$agent/$name"; done
: > "$agent/auth.json.lock"
! printf changed > /home/agent/.gitconfig
unset GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_CONFIG_COUNT GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL
export HOME=/home/agent GIT_CONFIG_NOSYSTEM=1
identity=$("$4" var GIT_AUTHOR_IDENT)
case "$identity" in 'Sandbox Test <sandbox@example.invalid> '*) ;; *) exit 1 ;; esac`, "sandbox-test", secret, input.profile.sessionDir, readonly, process.env.TEST_GIT ?? "/usr/bin/git"];
  for (let iteration = 0; iteration < 2; iteration++) {
    const result = spawnSync(...launchTuple(input), { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
  input.browserRpcFd = 3;
  // Bubblewrap inherits descriptors; the trusted bootstrap keeps only fd 3.
  input.args = ["-peu", "-c", "printf private-bridge >&3; test ! -e /proc/self/fd/4"];
  const inherited = spawnSync(...launchTuple(input), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] });
  assert.equal(inherited.status, 0, inherited.stderr || inherited.error?.message);
  assert.equal(inherited.output[3], "private-bridge");
  assert.equal(inherited.output[4], "");
  input.postRpcFd = 5;
  input.args = ["-peu", "-c", "printf messaging-bridge >&5; test ! -e /proc/self/fd/4; test ! -e /proc/self/fd/6"];
  const messaging = spawnSync(...launchTuple(input), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"] });
  assert.equal(messaging.status, 0, messaging.stderr || messaging.error?.message);
  assert.equal(messaging.output[5], "messaging-bridge");
  assert.equal(messaging.output[4], "");
  assert.equal(messaging.output[6], "");
  input.defaultsRpcFd = 6;
  input.args = ["-peu", "-c", "printf defaults-bridge >&6; test ! -e /proc/self/fd/4; test ! -e /proc/self/fd/7"];
  const defaults = spawnSync(...launchTuple(input), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"] });
  assert.equal(defaults.status, 0, defaults.stderr || defaults.error?.message);
  assert.equal(defaults.output[6], "defaults-bridge");
  assert.equal(defaults.output[7], "");
  assert.equal(readFileSync(join(input.outputDir, "written"), "utf8"), "output");
  assert.equal(readFileSync(join(input.profile.cwd, "written"), "utf8"), "project");
  assert.equal(readFileSync(join(input.history.tasks, "written"), "utf8"), "session");
  assert.equal(readFileSync(input.history.file, "utf8"), "parent");
  assert.equal(readFileSync(join(input.profile.sessionDir, "other.jsonl"), "utf8"), "sibling");
  assert.equal(readFileSync(join(readonly, "marker"), "utf8"), "unchanged");
  assert.match(readFileSync(join(input.root, "fixture-gitconfig"), "utf8"), /name = Sandbox Test/);
});

function launchTuple(input) {
  const launch = buildSandboxLaunch(input);
  // Never copy real host credentials in tests: replace ALL seed mounts with
  // deterministic fixture sources, even if the host happens to have auth.json.
  const args = [];
  const split = launch.args.indexOf("--");
  for (let i = 0; i < split; i++) {
    if (launch.args[i] === "--ro-bind" && (launch.args[i + 2].startsWith("/run/pi-seed/") || launch.args[i + 2] === "/home/agent/.gitconfig")) { i += 2; continue; }
    args.push(launch.args[i]);
  }
  const seeds = join(input.root, "fixture-seeds");
  mkdirSync(seeds, { recursive: true });
  for (const name of ["auth.json", "settings.json", "models.json"]) {
    writeFileSync(join(seeds, name), JSON.stringify({ fixture: name }));
    args.push("--ro-bind", join(seeds, name), `/run/pi-seed/${name}`);
  }
  const gitConfig = join(input.root, "fixture-gitconfig");
  writeFileSync(gitConfig, '[user]\n  name = Sandbox Test\n  email = sandbox@example.invalid\n');
  args.push("--ro-bind", gitConfig, "/home/agent/.gitconfig");
  return [launch.executable, [...args, ...launch.args.slice(split)]];
}

enabledTest("keeps only explicit browser, messaging and defaults capabilities", (t) => {
  const input = fixture(t);
  const without = buildSandboxLaunch(input).args;
  assert.equal(without.includes("--preserve-fds"), false);
  assert.equal(without[without.indexOf("pi-rpc-sandbox-bootstrap") + 4], "0");
  const { args } = buildSandboxLaunch({ ...input, browserRpcFd: 3 });
  assert.equal(args.includes("--preserve-fds"), false);
  assert.equal(args[args.indexOf("pi-rpc-sandbox-bootstrap") + 4], "1");
  for (const fd of [0, 1, 2, 4, "3", [3], null]) assert.throws(() => buildSandboxLaunch({ ...input, browserRpcFd: fd }), /must be 3/);
  const post = buildSandboxLaunch({ ...input, postRpcFd: 5 }).args;
  assert.equal(post[post.indexOf("pi-rpc-sandbox-bootstrap") + 6], "1");
  assert.equal(without[without.indexOf("pi-rpc-sandbox-bootstrap") + 6], "0");
  for (const fd of [0, 1, 2, 3, 4, 6, "5", [5], null]) assert.throws(() => buildSandboxLaunch({ ...input, postRpcFd: fd }), /must be 5/);
  assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { enable: false }, postRpcFd: 5 }), /requires filesystem isolation/);
  const defaults = buildSandboxLaunch({ ...input, defaultsRpcFd: 6 }).args;
  assert.equal(defaults[defaults.indexOf("pi-rpc-sandbox-bootstrap") + 7], "1");
  assert.equal(without[without.indexOf("pi-rpc-sandbox-bootstrap") + 7], "0");
  for (const fd of [0, 1, 2, 3, 4, 5, 7, "6", [6], null]) assert.throws(() => buildSandboxLaunch({ ...input, defaultsRpcFd: fd }), /must be 6/);
  assert.throws(() => buildSandboxLaunch({ ...input, sandbox: { enable: false }, defaultsRpcFd: 6 }), /requires filesystem isolation/);
});

enabledTest("disk caches are fresh per child and leave the rest of HOME private", async t => {
  const input = fixture(t);
  if ([0x01021994, 0x858458f6].includes(statfsSync(input.root).type)) return t.skip("tmpfs test root");
  input.sandbox.diskCaches = true;
  assert.throws(() => buildSandboxLaunch(input), /missing private/);
  const caches = [];
  const launch = () => spawnWithSessionCaches(input.sandbox, cacheMounts => {
    const { args } = buildSandboxLaunch(input, { cacheMounts });
    assert.deepEqual(mounts(args, "--tmpfs").map(([dest]) => dest), ["/run", "/home/agent"]);
    const rw = mounts(args, "--bind");
    for (const dest of ["/tmp", "/home/agent/.gradle", "/home/agent/.cargo", "/home/agent/.cache", "/home/agent/.local/share/nix"]) {
      const [src] = rw.find(([, target]) => target === dest);
      assert.equal(statSync(src).mode & 0o777, 0o700);
      assert.ok(src.startsWith(input.root + "/pi-build-"));
    }
    assert.ok(!rw.some(([, dest]) => dest === "/home/agent" || dest.startsWith("/home/agent/.pi")));
    caches.push(cacheMounts[0][0]);
    return new EventEmitter();
  }, input.root);
  const first = launch();
  const second = launch();
  assert.notEqual(caches[0], caches[1]);
  first.emit("close");
  for (let i = 0; i < 100 && existsSync(caches[0]); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(!existsSync(caches[0]));
  assert.ok(existsSync(caches[1]));
  second.emit("close");
  for (let i = 0; i < 100 && existsSync(caches[1]); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(!existsSync(caches[1]));
  let failed;
  assert.throws(() => spawnWithSessionCaches(input.sandbox, paths => {
    failed = paths[0][0];
    throw new Error("spawn failed");
  }, input.root), /spawn failed/);
  assert.ok(!existsSync(failed));
});
