// Only reachability/read failures are retryable. Never apply this to writes.
export function isConnectionInterruption(error) {
  return [408, 429, 500, 502, 503, 504].includes(error.status)
    || (!error.status && ["network_error", "timeout"].includes(error.code));
}

// Browser online status does not track VPN reachability. Keep polling, but wake
// early when the network or foreground returns. Abort always removes listeners.
export function waitForReconnect(delay, signal, target = globalThis) {
  return new Promise((resolve, reject) => {
    const finish = () => { cleanup(); resolve(); };
    const abort = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      target.removeEventListener("online", finish);
      target.removeEventListener("focus", finish);
    };
    const timer = setTimeout(finish, delay);
    target.addEventListener("online", finish, { once: true });
    target.addEventListener("focus", finish, { once: true });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
