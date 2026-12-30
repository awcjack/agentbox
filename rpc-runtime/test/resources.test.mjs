import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { SessionResources } from "../resources.mjs";

// Exercise the real fd-8 gate, including a detached descendant and an extra
// bridge descriptor. No cgroup privileges or installed Pi required.
for (const allowed of [true, false]) {
  test(`resource placement gate ${allowed ? "releases only after acknowledgement" : "fails closed"}`, { skip: process.platform !== "linux" }, async t => {
    const placement = Promise.withResolvers();
    const resources = new SessionResources({ presets: { rust: { cargoJobs: 2 } } }, "rust", () => placement.promise);
    const shell = process.env.TEST_BASH || "/bin/sh";
    const child = resources.spawn(spawn, {
      executable: shell,
      args: ["-c", 'printf "%s" "$1" >&3; "$2" -c \'echo "$CARGO_BUILD_JOBS"\' & wait', "probe", "hello world", shell],
    }, { env: resources.environment(), stdio: ["pipe", "pipe", "pipe", "pipe"], detached: true });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const closed = once(child, "close");
    const ready = resources.place(() => assert.ok(allowed));
    let out = "", bridge = "";
    child.stdout.on("data", data => { out += data; });
    child.stdio[3].on("data", data => { bridge += data; });
    await once(child, "spawn");
    assert.equal(bridge, "");
    if (allowed) {
      placement.resolve({});
      await ready;
      assert.equal((await closed)[0], 0);
      assert.equal(bridge, "hello world");
      assert.equal(out, "2\n");
    } else {
      placement.reject(new Error("denied"));
      await assert.rejects(ready, /denied/);
      assert.equal((await closed)[0], 125);
      assert.equal(bridge + out, "");
    }
  });
}
