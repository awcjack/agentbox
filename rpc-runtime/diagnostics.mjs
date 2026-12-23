import { constants } from 'node:fs';
import { lstat, mkdir, open, rename } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

const events = new Set([
  'runtime_started', 'runtime_shutdown', 'runtime_startup_failed', 'session_started', 'session_first_output',
  'agent_start', 'agent_end', 'agent_settled', 'assistant_error', 'auto_retry_start',
  'auto_retry_end', 'compaction_start', 'compaction_end', 'summarization_retry_scheduled',
  'summarization_retry_attempt_start', 'summarization_retry_finished', 'protocol_error',
  'child_exit', 'stop_requested', 'command_timeout', 'command_requested',
]);
const reasons = new Set([
  'explicit_end', 'idle_cleanup', 'runtime_shutdown', 'conversation_replaced',
  'startup_failed', 'manual', 'threshold', 'overflow', 'unknown',
]);
const signals = new Set([
  'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS',
  'SIGFPE', 'SIGKILL', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM',
  'SIGTERM', 'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU',
  'SIGURG', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH',
  'SIGIO', 'SIGPWR', 'SIGSYS',
]);
const commands = new Set(['abort', 'abort_retry', 'set_auto_retry']);
const uuid = /^(?:pi-workflow-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;

function classify(error) {
  // Never stringify arbitrary objects (including their toJSON/toString methods).
  const text = (typeof error === 'string' ? error : error instanceof Error ? error.message : '');
  const message = typeof text === 'string' ? text.slice(0, 8192) : '';
  const websocket = /websocket\s+(?:connection\s+)?closed(?:\s+with)?(?:\s+code)?\s*[:=]?\s*(\d{4})(?!\d)/i.exec(message);
  let errorKind = 'unknown';
  if (/retry cancelled/i.test(message)) errorKind = 'cancelled';
  else if (/quota|billing|insufficient[_ ]credits/i.test(message)) errorKind = 'quota';
  else if (/context.{0,40}(?:overflow|exceed|too (?:large|long)|limit)|too many tokens/i.test(message)) errorKind = 'context_overflow';
  else if (/output token limit reached|incomplete\.max_output_tokens/i.test(message)) errorKind = 'output_limit';
  else if (/rate[ _-]?limit|too many requests/i.test(message)) errorKind = 'rate_limit';
  else if (/timeout|timed out/i.test(message)) errorKind = 'timeout';
  else if (/websocket/i.test(message)) errorKind = 'websocket';
  else if (/connection|econnreset|econnrefused|fetch failed|network error/i.test(message)) errorKind = 'connection';
  return { errorKind, ...(websocket ? { websocketCode: Number(websocket[1]) } : {}) };
}

function serialize(event, fields, now) {
  if (!events.has(event)) return;
  const record = { v: 1, timestamp: new Date(now()).toISOString(), event };
  for (const key of ['sessionId', 'nativeSessionId']) {
    const value = fields[key];
    if (typeof value === 'string' && value.length <= 48 && uuid.test(value)) record[key] = value;
  }
  for (const key of ['attempt', 'maxAttempts', 'delayMs', 'startupMs']) {
    const value = fields[key];
    if (Number.isSafeInteger(value) && value >= 0 && value <= 2147483647) record[key] = value;
  }
  const code = fields.code;
  if (code === null || (Number.isInteger(code) && code >= 0 && code <= 255)) record.code = code;
  for (const key of ['success', 'aborted', 'willRetry', 'hadError']) {
    const value = fields[key];
    if (typeof value === 'boolean') record[key] = value;
  }
  const { reason, signal, error } = fields;
  if (reasons.has(reason)) record.reason = reason;
  if (signals.has(signal)) record.signal = signal;
  if (error !== undefined) Object.assign(record, classify(error));
  if (event === 'command_requested') {
    const { command, enabled } = fields;
    if (commands.has(command)) record.command = command;
    if (typeof enabled === 'boolean') record.enabled = enabled;
  }
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

/** Best-effort, single-writer JSONL journal. Never pass diagnostic failures to the agent. */
export function createDiagnosticJournal({ path, maxBytes = 1048576, maxPending = 256, now = Date.now, onError = () => {} } = {}) {
  let disabled = false;
  let closed = false;
  let reported = false;
  let handle;
  let size = 0;
  let pending = 0;
  let draining;
  let closing;
  const queue = [];

  function fail() {
    disabled = true;
    queue.length = 0;
    if (!reported) {
      reported = true;
      try {
        // This is deliberately constant: no paths, exceptions, or OS messages.
        Promise.resolve(onError('Diagnostic journal disabled')).catch(() => {});
      } catch { /* A diagnostic callback must not affect the agent either. */ }
    }
  }

  async function openRegular(file, flags) {
    const fileHandle = await open(file, flags | safeFlags, 0o600);
    try {
      const stat = await fileHandle.stat();
      if (!stat.isFile()) throw new Error('Unsafe journal');
      await fileHandle.chmod(0o600);
      if (stat.size > maxBytes) await fileHandle.truncate(0);
      return { fileHandle, size: stat.size > maxBytes ? 0 : stat.size };
    } catch (error) {
      await fileHandle.close().catch(() => {});
      throw error;
    }
  }

  async function checkBackup() {
    let backup;
    try {
      backup = await openRegular(`${path}.1`, constants.O_WRONLY);
      await backup.fileHandle.sync();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    } finally {
      if (backup) await backup.fileHandle.close();
    }
  }

  async function initialize() {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await checkBackup();
    const current = await openRegular(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
    handle = current.fileHandle;
    size = current.size;
  }

  async function rotate() {
    // Do not rename an unexpected replacement of the open file.
    const [opened, current] = await Promise.all([handle.stat(), lstat(path)]);
    if (!current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino) throw new Error('Unsafe journal');
    await checkBackup();
    await handle.sync();
    await handle.close();
    handle = undefined;
    // rename replaces the directory entry itself, never follows a .1 symlink.
    await rename(path, `${path}.1`);
    const currentFile = await openRegular(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL);
    handle = currentFile.fileHandle;
    size = 0;
  }

  async function drain() {
    try {
      if (!handle) await initialize();
      while (queue.length && !disabled) {
        const line = queue.shift();
        if (size + line.length > maxBytes) await rotate();
        await handle.writeFile(line);
        size += line.length;
        pending--;
      }
    } catch {
      fail();
      if (handle) await handle.close().catch(() => {});
      handle = undefined;
    } finally {
      draining = undefined;
    }
  }

  function record(event, fields = {}) {
    try {
      if (closed || disabled || pending >= maxPending) return;
      const line = serialize(event, fields, now);
      if (!line || line.length > maxBytes) return;
      queue.push(line);
      pending++;
      if (!draining) {
        draining = Promise.resolve().then(drain);
      }
    } catch { /* Unserializable inputs are dropped, not runtime failures. */ }
  }

  function close() {
    closed = true;
    closing ??= (async () => {
      try {
        await draining;
        if (handle) await handle.sync();
      } catch { fail(); }
      finally {
        if (handle) {
          try { await handle.close(); } catch { fail(); }
          handle = undefined;
        }
      }
    })();
    return closing;
  }

  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isSafeInteger(maxPending) || maxPending < 1 || typeof now !== 'function') fail();
  return { record, close };
}
