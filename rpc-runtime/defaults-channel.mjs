import { projectDefaults, validateDefaultsRequest } from './defaults-store.mjs';

const MAX_RECORD = 8192;
const MAX_PENDING = 4;
const failure = () => new Error('Defaults channel unavailable');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, expected) => object(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const validId = id => Number.isSafeInteger(id) && id > 0;

// Bound bytes before parsing, including records split across arbitrary pipe chunks.
function transport(stream, onRecord, onClose) {
  let buffer = Buffer.alloc(0), closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    buffer = Buffer.alloc(0);
    onClose();
    stream.destroy();
  };
  stream.on('error', close);
  stream.on('end', close);
  stream.on('close', close);
  stream.on('data', chunk => {
    if (closed) return;
    try {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < bytes.length && !closed) {
        const newline = bytes.indexOf(10, offset);
        const end = newline < 0 ? bytes.length : newline + 1;
        if (buffer.length + end - offset > MAX_RECORD) throw failure();
        buffer = Buffer.concat([buffer, bytes.subarray(offset, end)]);
        offset = end;
        if (newline >= 0) {
          const text = buffer.toString('utf8');
          // Reject invalid UTF-8 rather than accepting replacement characters.
          if (!Buffer.from(text).equals(buffer)) throw failure();
          buffer = Buffer.alloc(0);
          onRecord(JSON.parse(text));
        }
      }
    } catch { close(); }
  });
  return {
    close,
    send(record) {
      if (closed) throw failure();
      try {
        const data = JSON.stringify(record) + '\n';
        if (Buffer.byteLength(data) > MAX_RECORD || stream.writableLength + Buffer.byteLength(data) > MAX_RECORD * MAX_PENDING) throw failure();
        stream.write(data, error => { if (error) close(); });
      } catch { close(); throw failure(); }
    },
    get closed() { return closed; },
  };
}

function snapshot(value) {
  if (!object(value)) throw failure();
  const projected = projectDefaults(value);
  // Response data must already be a validated projection, not full settings.
  if (Object.keys(value).length !== Object.keys(projected).length
    || Object.keys(value).some(key => JSON.stringify(value[key]) !== JSON.stringify(projected[key]))) throw failure();
  return projected;
}

export function createDefaultsClient(stream, { timeoutMs = 5000 } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error('Invalid defaults timeout');
  const pending = new Map();
  let nextId = 1;
  const channel = transport(stream, record => {
    if (!object(record) || !validId(record.id) || !pending.has(record.id)) throw failure();
    const entry = pending.get(record.id);
    if (record.ok === true && keys(record, ['id', 'ok', 'data'])) {
      const data = snapshot(record.data);
      pending.delete(record.id);
      clearTimeout(entry.timer);
      entry.resolve(data);
    } else if (record.ok === false && keys(record, ['id', 'ok', 'error']) && record.error === 'Defaults request failed') {
      pending.delete(record.id);
      clearTimeout(entry.timer);
      entry.reject(failure());
    } else throw failure();
  }, () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(failure()); }
    pending.clear();
  });
  return {
    request(operation, args = []) {
      return new Promise((resolve, reject) => {
        try {
          validateDefaultsRequest(operation, args);
          if (channel.closed || pending.size >= MAX_PENDING || !validId(nextId)) throw failure();
          const id = nextId++;
          const timer = setTimeout(() => channel.close(), timeoutMs);
          pending.set(id, { resolve, reject, timer });
          channel.send({ id, operation, args });
        } catch { reject(failure()); }
      });
    },
    close: channel.close,
  };
}

/** A bounded, serialized supervisor endpoint. Authorization belongs in handler. */
export function serveDefaultsChannel(stream, handler) {
  let active = 0, lastId = 0, queue = Promise.resolve();
  const channel = transport(stream, record => {
    if (!keys(record, ['id', 'operation', 'args']) || !validId(record.id) || record.id <= lastId || active >= MAX_PENDING) throw failure();
    validateDefaultsRequest(record.operation, record.args);
    lastId = record.id;
    active++;
    queue = queue.then(async () => {
      if (channel.closed) return;
      try {
        const result = await handler({ operation: record.operation, args: record.args });
        channel.send({ id: record.id, ok: true, data: projectDefaults(result) });
      } catch {
        if (!channel.closed) channel.send({ id: record.id, ok: false, error: 'Defaults request failed' });
      } finally { active--; }
    }).catch(() => channel.close());
  }, () => {});
  return { close: channel.close };
}

export async function createRemoteDefaultsStore(client) {
  let current = snapshot(await client.request('read'));
  const update = async (operation, args) => {
    validateDefaultsRequest(operation, args);
    current = snapshot(await client.request(operation, args));
  };
  return {
    read: () => projectDefaults(current),
    setModel: (provider, model) => update('setModel', [provider, model]),
    setThinking: level => update('setThinking', [level]),
    setAuto: enabled => update('setAuto', [enabled]),
    setDefaults: (provider, model, thinking, auto) => update('setDefaults', [provider, model, thinking, auto]),
  };
}
