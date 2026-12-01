const path = "/v1/browser/settings";
const validTimeoutMs = (value) => Number.isInteger(value) && (value === 0 || (value >= 10_000 && value <= 3_600_000));

function secondsToMs(value) {
  if (!/^\d{1,4}(?:\.\d{1,3})?$/.test(value)) return undefined;
  const [seconds, fraction = ""] = value.split(".");
  const ms = Number(seconds) * 1000 + Number(fraction.padEnd(3, "0"));
  return ms !== 0 && validTimeoutMs(ms) ? ms : undefined;
}

export function mountBrowserIdleSettings($, { request, onUnauthorized }) {
  const mode = $("browser-idle-mode"), seconds = $("browser-idle-seconds"), custom = $("browser-idle-custom");
  const save = $("save-browser-idle-timeout"), status = $("browser-idle-status"), managed = $("browser-idle-managed");
  let controller, settings, busy = false;
  function draft() {
    if (mode.value === "managed") return null;
    if (mode.value === "disabled") return 0;
    if (mode.value === "custom") return secondsToMs(seconds.value);
  }
  function render() {
    const writable = Boolean(settings?.canWrite && !busy);
    custom.hidden = !settings || mode.value !== "custom";
    mode.disabled = seconds.disabled = !writable;
    save.disabled = !writable || draft() === undefined || draft() === settings.idleTimeoutMs;
  }
  function accept(value, message) {
    if (!value || typeof value.canWrite !== "boolean" || !validTimeoutMs(value.managedIdleTimeoutMs)
      || (value.idleTimeoutMs !== null && !validTimeoutMs(value.idleTimeoutMs))) throw new Error("Invalid browser settings response");
    settings = value;
    mode.value = value.idleTimeoutMs === null ? "managed" : value.idleTimeoutMs === 0 ? "disabled" : "custom";
    const ms = value.idleTimeoutMs || value.managedIdleTimeoutMs || 1_800_000;
    seconds.value = String(ms / 1000);
    managed.textContent = value.managedIdleTimeoutMs === 0 ? "Managed default: Disabled." : `Managed default: ${value.managedIdleTimeoutMs / 1000} seconds.`;
    status.textContent = message || (value.canWrite ? "" : "Your token can view this setting but cannot change it.");
  }
  function close() {
    controller?.abort(); controller = undefined; settings = undefined; busy = false;
    managed.textContent = status.textContent = "";
    mode.value = "managed"; seconds.value = "";
    render();
  }
  async function open() {
    close();
    controller = new AbortController();
    const { signal } = controller;
    status.textContent = "Loading browser settings…";
    try {
      const value = await request(path, { signal });
      if (!signal.aborted) accept(value);
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401) onUnauthorized(error);
      else status.textContent = error.status === 403 ? "Your token cannot view browser settings."
        : error.status === 404 ? "Browser settings are unavailable on this server."
        : "Could not load browser settings. Reopen Settings to try again.";
    } finally { if (!signal.aborted) render(); }
  }
  mode.addEventListener("change", render);
  seconds.addEventListener("input", render);
  save.addEventListener("click", async () => {
    const value = draft();
    if (!controller || !settings?.canWrite || busy || value === undefined || value === settings.idleTimeoutMs) return;
    const { signal } = controller;
    busy = true; render();
    status.textContent = "Saving browser settings…";
    try {
      const response = await request(path, { method: "PUT", body: { idleTimeoutMs: value }, signal });
      if (!signal.aborted) accept(response, "Saved on the server. Applies to Pi RPC processes started after this change.");
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401) onUnauthorized(error);
      else {
        // Outcome might be unknown; reload instead of retrying silently.
        settings = undefined;
        status.textContent = "Could not confirm the save. Reopen Settings to check the server value.";
      }
    } finally { if (!signal.aborted) { busy = false; render(); } }
  });
  return { open, close };
}
