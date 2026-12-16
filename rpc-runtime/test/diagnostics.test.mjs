import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, mkdir, symlink, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDiagnosticJournal } from '../diagnostics.mjs';

const instant = '2026-01-02T03:04:05.000Z';
const now = () => Date.parse(instant);
const sessionId = '12345678-1234-1234-1234-123456789abc';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'diagnostic-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'private', 'events.jsonl') };
}
async function records(path) {
  return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('central allowlist drops raw payloads and retains only typed diagnostic metadata', async t => {
  const { path } = await fixture(t);
  const journal = createDiagnosticJournal({ path, now });
  const secret = 'AUTH_BEARER_FAKE_SECRET prompt: private message';
  journal.record(secret, { error: secret });
  journal.record('assistant_error', {
    sessionId, nativeSessionId: `pi-workflow-${sessionId}`, attempt: 2, maxAttempts: 5,
    delayMs: 1000, code: null, success: false, aborted: false, willRetry: true, hadError: true,
    reason: 'threshold', signal: 'SIGTERM',
    error: new Error(`WebSocket closed 1012 ${secret}`),
    prompt: secret, content: secret, args: { authorization: secret }, result: secret,
    headers: { Authorization: secret }, provider: secret, model: secret, name: secret,
    cwd: secret, profile: secret, errorKind: secret, websocketCode: 9999, timestamp: secret,
    toJSON() { throw new Error('must not call'); },
  });
  journal.record('agent_end', {
    sessionId: secret, nativeSessionId: `${sessionId} extra`, attempt: -1,
    maxAttempts: Infinity, delayMs: 2147483648, code: 256, success: 'yes',
    aborted: 1, willRetry: null, hadError: {}, reason: secret, signal: secret,
    command: 'abort', enabled: true,
  });
  await journal.close();
  const data = await records(path);
  assert.deepEqual(data, [{
    v: 1, timestamp: instant, event: 'assistant_error', sessionId,
    nativeSessionId: `pi-workflow-${sessionId}`, attempt: 2, maxAttempts: 5,
    delayMs: 1000, code: null, success: false, aborted: false, willRetry: true,
    hadError: true, reason: 'threshold', signal: 'SIGTERM', errorKind: 'websocket', websocketCode: 1012,
  }, { v: 1, timestamp: instant, event: 'agent_end' }]);
  assert.equal((await readFile(path, 'utf8')).includes(secret), false);
});

test('error classification emits fixed categories only, including sanitized retry cancellation', async t => {
  const { path } = await fixture(t);
  const journal = createDiagnosticJournal({ path, now });
  const cases = [
    ['Retry cancelled: authorization fake-secret', 'cancelled'],
    ['billing quota exhausted: private prompt', 'quota'],
    ['Context window exceeded: private content', 'context_overflow'],
    ['Output token limit reached: private response', 'output_limit'],
    ['rate_limit: private provider', 'rate_limit'], ['request timed out: private URL', 'timeout'],
    ['ECONNRESET: private URL', 'connection'], ['WebSocket error: private text', 'websocket'],
    ['AUTH fake-secret prompt private', 'unknown'], [{ message: 'billing' }, 'unknown'],
    ['WebSocket closed 10123 private', 'websocket'],
  ];
  for (const [error] of cases) journal.record('assistant_error', { error });
  await journal.close();
  assert.deepEqual((await records(path)).map(({ errorKind, websocketCode }) => [errorKind, websocketCode]),
    cases.map(([, kind]) => [kind, undefined]));
});

test('command whitelist and hostile getters cannot bypass sanitization or throw', async t => {
  const { path } = await fixture(t);
  const journal = createDiagnosticJournal({ path, now });
  for (const command of ['abort', 'abort_retry', 'set_auto_retry', 'private-command']) {
    journal.record('command_requested', { command, enabled: true });
  }
  let reads = 0;
  journal.record('agent_end', { get success() { return ++reads === 1 ? true : 'private'; } });
  assert.doesNotThrow(() => journal.record('agent_end', new Proxy({}, { get() { throw new Error('private'); } })));
  assert.doesNotThrow(() => journal.record('agent_end', null));
  assert.doesNotThrow(() => journal.record('assistant_error', { error: { toString() { throw new Error('private'); } } }));
  await journal.close();
  const data = await records(path);
  assert.deepEqual(data.slice(0, 4).map(row => row.command), ['abort', 'abort_retry', 'set_auto_retry', undefined]);
  assert.equal(data[4].success, true);
  assert.equal(data[5].errorKind, 'unknown');
  assert.equal((await readFile(path, 'utf8')).includes('private'), false);
});

test('bounded admission is nonblocking, ordered, drains on close, and ignores later records', async t => {
  const { path } = await fixture(t);
  const journal = createDiagnosticJournal({ path, now, maxPending: 3 });
  for (let attempt = 0; attempt < 10000; attempt++) {
    assert.equal(journal.record('auto_retry_start', { attempt }), undefined);
  }
  const closing = journal.close();
  assert.equal(journal.close(), closing);
  journal.record('runtime_shutdown');
  await closing;
  assert.deepEqual((await records(path)).map(row => row.attempt), [0, 1, 2]);
});

test('successive asynchronous batches stay ordered', async t => {
  const { path } = await fixture(t);
  const journal = createDiagnosticJournal({ path, now });
  for (let attempt = 0; attempt < 40; attempt++) {
    journal.record('auto_retry_start', { attempt });
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  await journal.close();
  assert.deepEqual((await records(path)).map(row => row.attempt), Array.from({ length: 40 }, (_, i) => i));
});

test('reopen appends without reading old content; file and new parent have restrictive modes', async t => {
  const { path, dir } = await fixture(t);
  const journal = createDiagnosticJournal({ path, now });
  journal.record('runtime_started');
  await journal.close();
  const reopened = createDiagnosticJournal({ path, now });
  reopened.record('runtime_shutdown');
  await reopened.close();
  assert.deepEqual((await records(path)).map(row => row.event), ['runtime_started', 'runtime_shutdown']);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'private'))).mode & 0o777, 0o700);
});

test('rotation bounds both files and preserves the ordered suffix across reopen', async t => {
  const { path, dir } = await fixture(t);
  const maxBytes = 330;
  for (let batch = 0; batch < 2; batch++) {
    const journal = createDiagnosticJournal({ path, now, maxBytes });
    for (let i = 0; i < 10; i++) journal.record('auto_retry_start', { attempt: batch * 10 + i });
    await journal.close();
    for (const file of [path, `${path}.1`]) {
      assert.ok((await stat(file)).size <= maxBytes);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
    }
  }
  assert.deepEqual((await readdir(join(dir, 'private'))).sort(), ['events.jsonl', 'events.jsonl.1']);
  const attempts = [...await records(`${path}.1`), ...await records(path)].map(row => row.attempt);
  assert.ok(attempts.length >= 2);
  assert.deepEqual(attempts, Array.from({ length: attempts.length }, (_, i) => 20 - attempts.length + i));
});

test('oversized existing files are bounded without copying arbitrary content', async t => {
  const { path, dir } = await fixture(t);
  await mkdir(join(dir, 'private'));
  await writeFile(path, 'PRIVATE'.repeat(1000));
  await writeFile(`${path}.1`, 'PRIVATE'.repeat(1000));
  const journal = createDiagnosticJournal({ path, now, maxBytes: 200 });
  journal.record('runtime_started');
  await journal.close();
  assert.equal((await records(path))[0].event, 'runtime_started');
  assert.equal(await readFile(`${path}.1`, 'utf8'), '');
  assert.ok((await stat(path)).size <= 200);
});

test('oversized records are dropped instead of violating the byte limit', async t => {
  const { path } = await fixture(t);
  const journal = createDiagnosticJournal({ path, now, maxBytes: 1 });
  journal.record('runtime_started');
  await journal.close();
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('log and backup symlinks are rejected without touching their targets', async t => {
  for (const suffix of ['', '.1']) {
    const { path, dir } = await fixture(t);
    await mkdir(join(dir, 'private'));
    const target = join(dir, 'target');
    await writeFile(target, 'PRIVATE target', { mode: 0o644 });
    const originalMode = (await stat(target)).mode & 0o777;
    await symlink(target, `${path}${suffix}`);
    const errors = [];
    const journal = createDiagnosticJournal({ path, now, onError: message => errors.push(message) });
    journal.record('runtime_started');
    await journal.close();
    assert.deepEqual(errors, ['Diagnostic journal disabled']);
    assert.equal(await readFile(target, 'utf8'), 'PRIVATE target');
    assert.equal((await stat(target)).mode & 0o777, originalMode);
  }
});

test('backup symlink introduced before rotation is not followed', { timeout: 3000 }, async t => {
  const { path, dir } = await fixture(t);
  const errors = [];
  const journal = createDiagnosticJournal({ path, now, maxBytes: 100, onError: message => errors.push(message) });
  journal.record('runtime_started');
  // Observe completion without exposing a flush/test-hook API on the journal.
  for (;;) {
    const size = await stat(path).then(info => info.size, () => 0);
    if (size > 0) break;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  const target = join(dir, 'target');
  await writeFile(target, 'PRIVATE');
  await symlink(target, `${path}.1`);
  journal.record('runtime_started');
  await journal.close();
  assert.equal(errors.length, 1);
  assert.equal(await readFile(target, 'utf8'), 'PRIVATE');
  assert.equal((await records(path)).length, 1);
});

test('directories and FIFOs fail promptly, report once, and disable logging', { timeout: 3000 }, async t => {
  for (const kind of ['directory', ...(process.platform === 'win32' ? [] : ['fifo'])]) {
    const { path, dir } = await fixture(t);
    await mkdir(join(dir, 'private'));
    if (kind === 'directory') await mkdir(path);
    else execFileSync('mkfifo', [path]);
    const errors = [];
    const journal = createDiagnosticJournal({ path, now, onError: message => { errors.push(message); throw new Error('private callback'); } });
    assert.doesNotThrow(() => journal.record('runtime_started'));
    await journal.close();
    journal.record('runtime_shutdown');
    await journal.close();
    assert.deepEqual(errors, ['Diagnostic journal disabled']);
  }
});

test('invalid configuration and parent failures remain isolated and sanitized', async t => {
  const { dir } = await fixture(t);
  const parent = join(dir, 'not-a-directory');
  await writeFile(parent, 'PRIVATE');
  for (const options of [{ path: 'relative/private' }, { path: null }, { path: join(parent, 'journal') },
    { path: join(dir, 'journal'), maxBytes: NaN }, { path: join(dir, 'journal'), maxPending: 0 }]) {
    const errors = [];
    const journal = createDiagnosticJournal({ ...options, onError: message => { errors.push(message); return Promise.reject(new Error('private')); } });
    assert.doesNotThrow(() => journal.record('runtime_started'));
    await journal.close();
    assert.deepEqual(errors, ['Diagnostic journal disabled']);
  }
  assert.equal(await readFile(parent, 'utf8'), 'PRIVATE');
});
