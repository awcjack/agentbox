function bytes(value) {
  if (value == null) return "unavailable";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return `${Number(value.toFixed(2))} ${units[index]}`;
}

function describe(preset) {
  if (!preset) return "Shared: no per-session limits or Cargo job override.";
  const details = [`Memory limit: ${bytes(preset.memoryMax)}`];
  if (preset.memoryHigh != null) details.push(`throttle at ${bytes(preset.memoryHigh)}`);
  details.push(`CPU limit: ${preset.cpuLimit ?? "none"}`, `Cargo jobs at launch: ${preset.cargoJobs ?? "unchanged"}`);
  if (preset.cargoDebug != null) details.push(`Cargo dev/test debug level: ${preset.cargoDebug}`);
  return details.join(" · ");
}

export function mountResources({ $, api, path, active, report, showNotice, readOnly, authSignal }) {
  const button = $("session-resources"), dialog = $("resources-dialog"), apply = $("resources-apply");
  const create = $("new-preset"), select = $("resources-preset");
  let presets = new Map(), defaults = {}, current = null, target = null;

  function populate(input, name) {
    input.replaceChildren(new Option("Shared", ""));
    for (const key of presets.keys()) input.append(new Option(key, key));
    input.value = presets.has(name) ? name : "";
  }
  function describeNew() { $("new-preset-detail").textContent = describe(presets.get(create.value)); }
  create.addEventListener("change", describeNew);

  function running(ctx) {
    return presets.size && ctx && active(ctx) && ctx.meta.status === "running" && !ctx.record.ending;
  }
  function updateSelection() {
    select.disabled = !target?.data || target.busy || readOnly();
    apply.disabled = select.disabled || (select.value || null) === target.data.resourcePreset;
    $("resources-detail").textContent = target?.data ? describe(presets.get(select.value)) : "";
  }
  select.addEventListener("change", updateSelection);

  async function request(view, write) {
    const { ctx } = view;
    if (write) ctx.record.applyingResources = button.disabled = true;
    view.busy = true;
    updateSelection();
    $("resources-status").textContent = write ? "Applying preset…" : "Loading resources…";
    try {
      const data = await api.request(path(ctx, "/resources"), write
        ? { method: "PUT", nativeSessionId: ctx.meta.nativeSessionId, body: { resourcePreset: select.value || null }, signal: authSignal() }
        : { signal: ctx.controller.signal });
      if (!running(ctx)) return;
      if (write) {
        ctx.meta.resourcePreset = data.resourcePreset;
        showNotice(`Resource preset applied: ${data.resourcePreset ?? "Shared"}.`);
      }
      if (target !== view || !dialog.open) return;
      view.data = data;
      populate(select, data.resourcePreset);
      $("resources-status").textContent = `${write ? "Applied" : "Current"}: ${data.resourcePreset ?? "Shared"} · At launch: ${data.launchPreset ?? "Shared"}`;
      $("resources-stats").textContent = `Memory: ${bytes(data.currentBytes)} · Peak: ${bytes(data.peakBytes)} · OOM kills: ${data.oomKills ?? "unavailable"}`;
    } catch (error) {
      if (!active(ctx) || (!write && target !== view && error.status !== 401)) return;
      if (target === view) dialog.close();
      report(error, ctx, { write });
    } finally {
      if (write) {
        ctx.record.applyingResources = false;
        if (current?.record === ctx.record) button.disabled = false;
      }
      view.busy = false;
      if (target === view) updateSelection();
    }
  }
  button.addEventListener("click", () => {
    if (!running(current) || button.disabled || dialog.open) return;
    target = { ctx: current };
    $("resources-stats").textContent = "";
    select.replaceChildren();
    dialog.showModal();
    return request(target, false);
  });
  $("resources-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (dialog.open && running(target?.ctx) && !readOnly() && !apply.disabled) return request(target, true);
  });
  $("resources-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { if (!dialog.open) target = null; });

  return {
    configure({ resourcePresets = [], resourceDefaults = {} }) {
      presets = new Map(resourcePresets.map(preset => [preset.name, preset]));
      defaults = resourceDefaults;
      $("new-resources").hidden = !presets.size;
      if (!presets.size) {
        create.replaceChildren();
        dialog.close();
      }
    },
    prepareNew(profile) {
      if (!presets.size) return;
      populate(create, Object.hasOwn(defaults, profile) ? defaults[profile] : null);
      describeNew();
    },
    newFields() { return presets.size ? { resourcePreset: create.value || null } : {}; },
    sync(ctx) {
      current = ctx;
      button.hidden = !running(ctx);
      button.disabled = Boolean(ctx?.record.applyingResources);
      if (!dialog.open) return;
      if (button.hidden || target.ctx !== ctx) dialog.close();
      else updateSelection();
    },
  };
}
