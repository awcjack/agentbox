import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultsClient, serveDefaultsChannel, createRemoteDefaultsStore } from '../defaults-channel.mjs';
import { createFileDefaultsStore, projectDefaults } from '../defaults-store.mjs';

function pair(t) {
  let a, b;
  a = new Duplex({ read() {}, write(chunk, encoding, callback) { b.push(Buffer.from(chunk)); callback(); } });
  b = new Duplex({ read() {}, write(chunk, encoding, callback) { a.push(Buffer.from(chunk)); callback(); } });
  t.after(() => { a.destroy(); b.destroy(); });
  return [a, b];
}

test('projection excludes secrets and invalid defaults, copying nested models', () => {
  const input = { theme: 'secret', auth: { token: 'private' }, defaultProvider: 'bad/provider', defaultModel: 'org/model', agentboxDefaultModel: { provider: 'p', model: 'm', token: 'secret' }, defaultThinkingLevel: 'infinite', agentboxDefaultThinkingLevel: 'max', agentboxAutoDefault: false };
  const output = projectDefaults(input);
  assert.deepEqual(output, { defaultModel: 'org/model', agentboxDefaultModel: { provider: 'p', model: 'm' }, agentboxDefaultThinkingLevel: 'max', agentboxAutoDefault: false });
  output.agentboxDefaultModel.model = 'changed';
  assert.equal(input.agentboxDefaultModel.model, 'm');
});

test('fresh remote reads, save acknowledgement, all operations, no optimistic snapshot', async t => {
  const [a, b] = pair(t);
  let settings = { defaultProvider: 'p', theme: 'secret' };
  const calls = [];
  serveDefaultsChannel(b, async ({ operation, args }) => {
    calls.push([operation, args]);
    if (operation === 'setModel') settings = { defaultProvider: args[0], defaultModel: args[1] };
    if (operation === 'setThinking') settings.defaultThinkingLevel = args[0];
    if (operation === 'setAuto') settings.agentboxAutoDefault = args[0];
    if (operation === 'setDefaults') settings = { defaultProvider: args[0], defaultModel: args[1], defaultThinkingLevel: args[2], agentboxAutoDefault: args[3] };
    return settings;
  });
  const client = createDefaultsClient(a);
  const store = await createRemoteDefaultsStore(client);
  assert.deepEqual(store.read(), { defaultProvider: 'p' });
  const save = store.setModel('new', 'org/model');
  assert.deepEqual(store.read(), { defaultProvider: 'p' });
  await save;
  assert.equal(store.read().defaultModel, 'org/model');
  await store.setThinking('high');
  await store.setAuto(false);
  await store.setDefaults('other', 'm', 'off', true);
  settings.defaultModel = 'external';
  const fresh = await createRemoteDefaultsStore(client);
  assert.equal(fresh.read().defaultModel, 'external');
  assert.equal(store.read().defaultModel, 'm');
  assert.equal(calls.filter(([op]) => op === 'read').length, 2);
  client.close();
});

test('invalid requests never reach handler', async t => {
  const [a, b] = pair(t);
  let calls = 0;
  serveDefaultsChannel(b, () => { calls++; return {}; });
  const client = createDefaultsClient(a);
  for (const [op, args] of [['path', ['/settings']], ['read', ['x']], ['setModel', ['bad/provider', 'm']], ['setModel', ['p', 'white space']], ['setModel', ['p', 'a'.repeat(513)]], ['setThinking', ['invalid']], ['setAuto', [1]], ['setDefaults', ['p', 'm', 'off', true, {}]], ['read', { path: 'x' }]]) {
    await assert.rejects(client.request(op, args), /Defaults/);
  }
  assert.equal(calls, 0);
  client.close();
});

test('server rejects malformed, extra keys, forbidden operations and oversized framing', async t => {
  for (const data of ['{\n', JSON.stringify({ id: 1, operation: 'read', args: [], path: '/private' }) + '\n', JSON.stringify({ id: 1, operation: 'setTheme', args: ['x'] }) + '\n', 'x'.repeat(8193), JSON.stringify({ id: 1, operation: 'setAuto', args: ['yes'] }) + '\n']) {
    const [a, b] = pair(t);
    let calls = 0;
    serveDefaultsChannel(b, () => { calls++; });
    const closed = new Promise(resolve => b.once('close', resolve));
    a.write(data);
    await closed;
    assert.equal(calls, 0);
  }
});

test('client rejects malformed, oversized, unrelated and forbidden-key responses', async t => {
  for (const data of ['not-json\n', 'x'.repeat(8193), '{"id":99,"ok":true,"data":{}}\n', '{"id":1,"ok":true,"data":{"theme":"secret"}}\n', '{"id":1,"ok":true,"data":{"agentboxDefaultModel":{"provider":"p","model":"m","auth":"secret"}}}\n']) {
    const [a, b] = pair(t);
    const client = createDefaultsClient(a);
    const request = client.request('read');
    b.write(data);
    await assert.rejects(request, /Defaults channel unavailable/);
  }
});

test('pending bound, timeout, disconnect, close fail closed without retry', async t => {
  const [a] = pair(t);
  const client = createDefaultsClient(a, { timeoutMs: 20 });
  const pending = Array.from({ length: 4 }, () => assert.rejects(client.request('read'), /unavailable/));
  await assert.rejects(client.request('read'), /unavailable/);
  await Promise.all(pending);
  await assert.rejects(client.request('read'), /unavailable/);
  for (const event of ['end', 'error', 'close']) {
    const [socket] = pair(t);
    const c = createDefaultsClient(socket);
    const request = c.request('read');
    socket.emit(event, event === 'error' ? new Error('secret') : undefined);
    await assert.rejects(request, /unavailable/);
  }
});

test('handler failures are generic and snapshots remain unchanged', async t => {
  const [a, b] = pair(t);
  serveDefaultsChannel(b, ({ operation }) => {
    if (operation !== 'read') throw new Error('secret path and token');
    return { defaultModel: 'original' };
  });
  const client = createDefaultsClient(a);
  const store = await createRemoteDefaultsStore(client);
  await assert.rejects(store.setAuto(true), { message: 'Defaults channel unavailable' });
  assert.deepEqual(store.read(), { defaultModel: 'original' });
  client.close();
});

test('file store uses global lock, preserves unrelated keys, combined defaults use one write', async t => {
  const root = await mkdtemp(join(tmpdir(), 'defaults-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'dist/core'), { recursive: true });
  await writeFile(join(root, 'dist/core/settings-manager.js'), `
    let current = JSON.stringify({theme:'dark', auth:{token:'private'}});
    export const state = {locks:0, writes:0};
    export class FileSettingsStorage {
      constructor(cwd, agentDir) { state.cwd=cwd; state.agentDir=agentDir; }
      withLock(scope, fn) {
        if(scope !== 'global') throw Error('not global');
        state.locks++;
        const result=fn(current);
        if(result !== undefined) { current=result; state.writes++; }
      }
    }
  `);
  const { pathToFileURL } = await import('node:url');
  const { state } = await import(pathToFileURL(join(root, 'dist/core/settings-manager.js')).href);
  const store = await createFileDefaultsStore('/project', async () => ({ getPackageDir: () => root, getAgentDir: () => '/agent' }));
  await store.setDefaults('provider', 'org/model', 'xhigh', false);
  assert.equal(state.locks, 1);
  assert.equal(state.writes, 1);
  assert.deepEqual(store.read(), { theme: 'dark', auth: { token: 'private' }, defaultProvider: 'provider', defaultModel: 'org/model', agentboxDefaultModel: { provider: 'provider', model: 'org/model' }, defaultThinkingLevel: 'xhigh', agentboxDefaultThinkingLevel: 'xhigh', agentboxAutoDefault: false });
  await store.setModel('p', 'm');
  await store.setThinking('max');
  await store.setAuto(true);
  const writes = state.writes;
  await assert.rejects(store.setModel('bad/provider', 'm'));
  await assert.rejects(store.setAuto('yes'));
  await assert.rejects(store.setThinking('invalid'));
  assert.equal(state.writes, writes);
  assert.equal(store.read().theme, 'dark');
  assert.equal(store.read().agentboxAutoDefault, true);
});

test('split and coalesced records work and server limits queued work', async t => {
  const [a, b] = pair(t);
  let calls = 0;
  serveDefaultsChannel(b, () => { calls++; return {}; });
  let text = '';
  const received = new Promise(resolve => a.on('data', chunk => {
    text += chunk.toString();
    if (text.split('\n').length === 3) resolve();
  }));
  a.write('{"id":1,"opera');
  a.write('tion":"read","args":[]}\n{"id":2,"operation":"read","args":[]}\n');
  await received;
  assert.equal(calls, 2);
  assert.equal(JSON.parse(text.split('\n')[1]).id, 2);

  const [c, d] = pair(t);
  let invoked = 0;
  serveDefaultsChannel(d, () => { invoked++; return new Promise(() => {}); });
  const closed = new Promise(resolve => d.once('close', resolve));
  c.write(Array.from({ length: 5 }, (_, index) => JSON.stringify({ id: index + 1, operation: 'read', args: [] }) + '\n').join(''));
  await closed;
  assert.equal(invoked, 0);
});
