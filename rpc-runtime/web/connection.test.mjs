import test from "node:test";
import assert from "node:assert/strict";
import { isConnectionInterruption, waitForReconnect } from "./connection.mjs";

test("only temporary network/read failures qualify for connection recovery", () => {
  for (const status of [408, 429, 500, 502, 503, 504]) assert.equal(isConnectionInterruption({ status }), true);
  for (const code of ["network_error", "timeout"]) assert.equal(isConnectionInterruption({ status: 0, code }), true);
  for (const status of [200, 400, 401, 403, 404, 409, 413]) assert.equal(isConnectionInterruption({ status }), false);
  for (const code of ["invalid_response", "rpc_error", "unauthorized"]) assert.equal(isConnectionInterruption({ code }), false);
});

for (const event of ["online", "focus", null]) {
  test(`recovery wait resumes on ${event || "backoff expiry"} and cleans up listeners`, async () => {
    const target = new EventTarget(), controller = new AbortController();
    let added = 0, removed = 0;
    const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
    target.addEventListener = (...args) => { added++; add(...args); };
    target.removeEventListener = (...args) => { removed++; remove(...args); };
    const waiting = waitForReconnect(event ? 60_000 : 1, controller.signal, target);
    if (event) target.dispatchEvent(new Event(event));
    await waiting;
    assert.equal(added, 2); assert.equal(removed, 2);
    controller.abort(); // Settled wait is no longer attached to the controller.
  });
}

test("recovery wait cancels promptly, including an already aborted session", async () => {
  for (const alreadyAborted of [false, true]) {
    const controller = new AbortController(), reason = new Error("logged out");
    if (alreadyAborted) controller.abort(reason);
    const waiting = waitForReconnect(60_000, controller.signal, new EventTarget());
    if (!alreadyAborted) controller.abort(reason);
    await assert.rejects(waiting, (error) => error === reason);
  }
});
