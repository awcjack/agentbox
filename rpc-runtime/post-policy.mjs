// Each receiver has its own inbound history, keyed by sender. Outbound history
// belongs to a legacy extension instance or, in the broker, a whole root family.
const DUPLICATE_WINDOW_MS = 30_000;
const WINDOW_MS = 60_000;
const INBOUND_CAP = 4;
const OUTBOUND_CAP = 8;
const PER_TARGET_CAP = 4;

export class LoopGuard {
  recent = new Map();

  check(message, now = Date.now()) {
    const sender = message.from.address ?? `name:${message.from.name}`;
    const last = this.recent.get(sender);
    if (last && last.body === message.body && now - last.at < DUPLICATE_WINDOW_MS) return 'drop-duplicate';
    const times = (last?.times ?? []).filter(at => now - at < WINDOW_MS);
    if (times.length >= INBOUND_CAP) return 'drop-rate';
    times.push(now);
    this.recent.set(sender, { body: message.body, at: now, times });
    return 'deliver';
  }
}

export class OutboundGuard {
  recent = [];

  // Both transports resolve and deduplicate addresses before preflight. Count
  // recipients (not tool calls), and only record after successful deposit.
  assertAllowed(addresses, now = Date.now()) {
    this.recent = this.recent.filter(entry => now - entry.at < WINDOW_MS);
    const total = this.recent.length + addresses.length;
    const advice = 'Batch updates into one message; do not send acknowledgment-only replies.';
    if (total > OUTBOUND_CAP) {
      throw new Error(`send_message rate limit: at most ${OUTBOUND_CAP} messages per ${WINDOW_MS / 1000}s ` +
        `(this send would be ${total}). ${advice}`);
    }
    for (const address of addresses) {
      if (this.recent.filter(entry => entry.address === address).length >= PER_TARGET_CAP) {
        throw new Error(`send_message rate limit: at most ${PER_TARGET_CAP} messages to the same target ` +
          `per ${WINDOW_MS / 1000}s (${address}). ${advice}`);
      }
    }
  }

  record(addresses, now = Date.now()) {
    for (const address of addresses) this.recent.push({ address, at: now });
  }
}
