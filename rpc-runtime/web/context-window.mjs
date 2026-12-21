const count = (n) => n.toLocaleString("en-US");
const short = (n) => n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);

export function contextOptions({ minTokens, maxTokens, defaultTokens }) {
  const options = [["default", `Default · ${count(defaultTokens)} tokens`]];
  for (const n of [400000, 500000, maxTokens]) {
    if (n < minTokens || n > maxTokens || n === defaultTokens || options.some(([key]) => key === String(n))) continue;
    options.push([String(n), `${n === maxTokens ? "Maximum · " : ""}${count(n)} tokens`]);
  }
  return [...options, ["custom", "Custom…"]];
}

export function validateWindow(value, limits, current) {
  const { minTokens, maxTokens, defaultTokens, usedTokens } = limits;
  const tokens = value === "default" ? defaultTokens : Number(value);
  if (value !== "default" && (!/^\d+$/.test(value) || !Number.isSafeInteger(tokens) || tokens < minTokens || tokens > maxTokens)) {
    return { error: `Enter a whole number from ${count(minTokens)} to ${count(maxTokens)}.` };
  }
  if (tokens < current && usedTokens != null && usedTokens >= tokens) {
    return { error: "This conversation won't fit. Run /compact first, then retry the smaller window." };
  }
  return { tokens: tokens === defaultTokens ? null : tokens, unchanged: tokens === current };
}

export function mountContextWindow({ $, canEdit, save }) {
  const button = $("context-window"), dialog = $("window-dialog"), preset = $("window-preset"), input = $("window-tokens");
  let current, target;
  function validate() {
    const { model, contextLimits } = target.ctx.state;
    const custom = preset.value === "custom";
    $("window-custom").hidden = input.disabled = !custom;
    const result = validateWindow(custom ? input.value : preset.value, contextLimits, model.contextWindow);
    $("window-error").hidden = !result.error;
    $("window-error").textContent = result.error || "";
    $("window-apply").disabled = Boolean(result.error || result.unchanged);
    return result;
  }
  function editable(ctx) {
    return ctx?.state.contextLimits && ctx.meta.contextWindowAllowed === true && ctx.meta.nativeSessionId
      && ctx.state.sessionId === ctx.meta.nativeSessionId && canEdit(ctx);
  }
  function matches() {
    return target && target.ctx === current && editable(current) && target.nativeId === current.meta.nativeSessionId
      && target.provider === current.state.model.provider && target.modelId === current.state.model.id
      && target.previous === current.state.model.contextWindow;
  }
  button.addEventListener("click", () => {
    if (!editable(current)) return;
    const { model, contextLimits } = current.state;
    target = { ctx: current, nativeId: current.meta.nativeSessionId, provider: model.provider, modelId: model.id, previous: model.contextWindow };
    $("window-model").textContent = `${model.provider}/${model.id}`;
    const options = contextOptions(contextLimits);
    preset.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    preset.value = model.contextWindow === contextLimits.defaultTokens ? "default"
      : options.find(([key]) => key === String(model.contextWindow))?.[0] || "custom";
    input.value = String(model.contextWindow);
    $("window-range").textContent = `${count(contextLimits.minTokens)}–${count(contextLimits.maxTokens)} tokens`;
    validate();
    dialog.showModal();
  });
  preset.addEventListener("change", () => {
    validate();
    if (!input.disabled) { input.focus(); input.select(); }
  });
  input.addEventListener("input", validate);
  $("window-cancel").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { if (!dialog.open) target = null; });
  $("window-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!matches()) return dialog.close();
    const { tokens, error, unchanged } = validate();
    if (error || unchanged) return;
    const { ctx, nativeId, provider, modelId } = target;
    dialog.close();
    void save(ctx, nativeId, { type: "set_context_window", provider, modelId, tokens });
  });
  return (ctx, shellMode) => {
    current = ctx;
    const limits = ctx?.state.contextLimits, total = ctx?.state.model?.contextWindow;
    button.hidden = shellMode || !limits || !total;
    button.disabled = !editable(ctx);
    if (dialog.open && (button.hidden || !matches())) dialog.close();
    if (button.hidden) return;
    const used = limits.usedTokens;
    const usage = used == null ? `Usage unknown / ${count(total)} tokens` : `${count(used)} / ${count(total)} tokens (${Math.round(100 * used / total)}%)`;
    button.textContent = `Ctx ${used == null ? "" : `${short(used)}/`}${short(total)}`;
    button.title = `Context window: ${usage}`;
    button.setAttribute("aria-label", button.title);
    $("window-usage").textContent = usage;
    if (dialog.open) validate();
  };
}
