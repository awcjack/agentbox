import assert from 'node:assert/strict';
import test from 'node:test';
import { LoopGuard, OutboundGuard } from '../post-policy.mjs';

test('receivers drop repeats and enforce a rolling per-sender limit', () => {
  const guard = new LoopGuard();
  const receive = (body, at, address = 'a') => guard.check({ from: { address }, body }, at);
  assert.equal(receive('done', 0), 'deliver');
  assert.equal(receive('done', 29_999), 'drop-duplicate');
  assert.equal(receive('done', 30_000), 'deliver');
  assert.equal(receive('second', 35_000), 'deliver');
  assert.equal(receive('third', 40_000), 'deliver');
  assert.equal(receive('next', 59_999), 'drop-rate');
  assert.equal(receive('next', 59_999, 'b'), 'deliver');
  assert.equal(receive('next', 60_000), 'deliver');
});

test('outbound preflight counts recipients, not calls, and rejected sends cost nothing', () => {
  const guard = new OutboundGuard();
  const send = (addresses, at) => {
    guard.assertAllowed(addresses, at);
    guard.record(addresses, at);
  };
  for (let i = 0; i < 4; i++) send(['a'], i * 10_000);
  assert.throws(() => send(['b', 'a'], 40_000), /same target/);
  send(['b', 'c', 'd', 'e'], 40_000);
  assert.throws(() => send(['f'], 59_999), /at most 8/);
  send(['a'], 60_000);
  assert.throws(() => send(['f'], 60_001), /at most 8/);
});
