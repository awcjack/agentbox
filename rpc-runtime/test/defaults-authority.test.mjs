import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultsAuthority } from "../defaults-authority.mjs";

test("host defaults writes require one matching user command", () => {
  const a = createDefaultsAuthority();
  assert.throws(() => a.consume("setDefaults", ["p", "m", "high", false]));
  a.command("/agentbox-defaults save Provider/Org/Model high off");
  assert.throws(() => a.consume("setDefaults", ["Provider", "Org/Model", "medium", false]));
  a.consume("setDefaults", ["Provider", "Org/Model", "high", false]);
  assert.throws(() => a.consume("setDefaults", ["Provider", "Org/Model", "high", false]));
  for (const [command, op, args] of [
    ["model current", "setModel", ["p", "m"]], ["model p/m", "setModel", ["p", "m"]],
    ["thinking high", "setThinking", ["high"]], ["auto off", "setAuto", [false]],
  ]) { a.command(`/agentbox-defaults ${command}`); a.consume(op, args); }
});
test("auto-on requires explicit confirmation and cancellation revokes the entire save", () => {
  const a = createDefaultsAuthority();
  const args = ["p", "m", "high", true];
  a.command("/agentbox-defaults save p/m high on");
  const dialog = { id: "confirm-defaults", method: "confirm", title: "Enable auto by default?", message: "misleading child text" };
  assert.match(a.prepareUi(dialog).message, /broad authorization/);
  assert.throws(() => a.consume("setDefaults", args));
  a.confirm({ method: "confirm", title: "Unrelated" }, { confirmed: true });
  assert.throws(() => a.consume("setDefaults", args));
  a.confirm(dialog, { confirmed: false });
  assert.throws(() => a.consume("setDefaults", args));
  a.command("/agentbox-defaults save p/m high on");
  a.confirm(dialog, { confirmed: true });
  assert.throws(() => a.consume("setDefaults", args), "a stale confirmation cannot authorize a replacement command");
  a.prepareUi(dialog);
  a.confirm(dialog, { confirmed: true });
  a.consume("setDefaults", args);
});
test("stale, replaced and explicitly cleared grants cannot persist defaults", () => {
  let now = 0;
  const a = createDefaultsAuthority({ now: () => now, timeoutMs: 10 });
  a.command("/agentbox-defaults thinking high"); now = 10;
  assert.throws(() => a.consume("setThinking", ["high"]));
  a.command("/agentbox-defaults thinking high"); a.command("unrelated prompt");
  assert.throws(() => a.consume("setThinking", ["high"]));
  a.command("/agentbox-defaults thinking high"); a.clear();
  assert.throws(() => a.consume("setThinking", ["high"]));
});
