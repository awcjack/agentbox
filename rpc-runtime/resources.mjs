import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";

export function resourcePolicy(raw, sandbox) {
  const presets = raw.resourcePresets ?? {};
  const defaults = raw.resourceDefaults ?? {};
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  const positive = n => Number.isSafeInteger(n) && n > 0;
  if (!object(presets) || !object(defaults)) throw new Error("invalid resource policy");
  const names = Object.keys(presets);
  for (const [name, p] of Object.entries(presets)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(name) || !object(p)
      || Object.keys(p).some(k => !["memoryMax", "memoryHigh", "cpuLimit", "cargoJobs", "cargoDebug"].includes(k))
      || !positive(p.memoryMax) || p.memoryMax < 64 * 1024 ** 2
      || (p.memoryHigh != null && (!positive(p.memoryHigh) || p.memoryHigh > p.memoryMax))
      || (p.cpuLimit != null && (!positive(p.cpuLimit) || p.cpuLimit > 1024))
      || (p.cargoJobs != null && (!positive(p.cargoJobs) || p.cargoJobs > 1024))
      || (p.cargoDebug != null && ![0, 1, 2].includes(p.cargoDebug))) throw new Error(`invalid resource preset: ${name}`);
  }
  for (const value of Object.values(defaults)) {
    if (typeof value !== "string" || !Object.hasOwn(presets, value)) throw new Error("invalid resource default");
  }
  if (!names.length) return null;
  if (!sandbox.enable || process.platform !== "linux") throw new Error("resource presets require the Linux filesystem sandbox");
  return { presets, defaults, public: { resourcePresets: names.map(name => ({ name, ...presets[name] })), resourceDefaults: defaults } };
}

// One bounded exchange per action. The broker is outside the sandbox; never
// inherit the connection or accept paths, PIDs or numeric limits from the API.
export function requestResources(request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection("/run/agentbox-resources/control.sock");
    const timer = setTimeout(() => socket.destroy(new Error("resource broker timeout")), 8000);
    let text = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", data => {
      text += data;
      if (text.length > 2048) socket.destroy(new Error("oversized resource response"));
    });
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(timer);
      try {
        const response = JSON.parse(text);
        if (response.ok !== true) throw new Error("resource request rejected");
        resolve(response.stats);
      } catch (error) { reject(error); }
    });
  });
}

export class SessionResources {
  constructor(policy, name, request = requestResources) {
    this.policy = policy;
    this.name = this.launchPreset = name;
    this.request = request;
    // Revert starts two processes with the same RPC ID. Never reuse a group.
    this.group = randomUUID();
  }
  environment() {
    const p = this.name && this.policy.presets[this.name];
    return {
      ...(p?.cargoJobs != null && { CARGO_BUILD_JOBS: String(p.cargoJobs) }),
      ...(p?.cargoDebug != null && { CARGO_PROFILE_DEV_DEBUG: String(p.cargoDebug), CARGO_PROFILE_TEST_DEBUG: String(p.cargoDebug) }),
    };
  }
  async apply(action, name, pid) {
    const preset = name === null ? null : this.policy.presets[name];
    const stats = await this.request({ action, group: this.group, name, preset, pid });
    this.name = name;
    return stats;
  }
  // Do not let even the sandbox bootstrap fork before the kernel limits are
  // installed. EOF, a dead supervisor, or a broker failure cannot release Pi.
  spawn(spawnProcess, launch, options) {
    const stdio = [...options.stdio];
    while (stdio.length < 8) stdio.push("ignore");
    stdio.push("pipe");
    const shell = process.env.PI_RPC_SANDBOX_SHELL ?? "/bin/sh"; // validated by buildSandboxLaunch
    const child = spawnProcess(shell, ["-peu", "-c", 'read -r ok <&8 && [ "$ok" = go ] || exit 125; exec 8<&-; exec "$@"',
      "pi-resource-gate", launch.executable, ...launch.args], { ...options, stdio });
    const gate = child.stdio?.[8];
    gate?.on("error", () => {});
    this.place = async beforeExec => {
      try {
        if (!child.pid || !gate) throw new Error("no launcher pid");
        await this.apply("join", this.name, child.pid);
        if (gate.destroyed || child.exitCode != null) throw new Error("launcher exited");
        beforeExec();
        await new Promise((resolve, reject) => gate.end("go\n", err => err ? reject(err) : resolve()));
      } finally { gate?.destroy(); }
    };
    return child;
  }
}
