import { element } from "./markdown.mjs";

const fields = [
  ["input", "Input"], ["output", "Output"], ["cacheRead", "Cache read"],
  ["cacheWrite", "Cache write"], ["totalTokens", "Total tokens"], ["cost", "Est. USD"],
];
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const count = new Intl.NumberFormat("en-US");
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const price = (n, short = false) => n > 0 && n < (short ? 0.01 : 0.000001)
  ? short ? "<$0.01" : "<$0.000001"
  : short ? `$${n.toFixed(2)}` : dollars.format(n);

function breakdown(data) {
  const nodes = [];
  function row(name, totals) {
    nodes.push(element("h4", "", name));
    if (totals.unavailable) {
      nodes.push(element("p", "", "Usage unavailable"));
      return;
    }
    const list = element("dl");
    for (const [key, label] of fields) {
      const value = totals[key];
      if (!Number.isFinite(value) || value < 0) throw new Error("Invalid usage");
      const pair = element("div");
      pair.append(element("dt", "", label), element("dd", "", key === "cost" ? price(value) : count.format(value)));
      list.append(pair);
    }
    nodes.push(list);
  }
  nodes.push(element("h3", "", "By session"));
  row("Combined total", data.total);
  row("Main session", data.main);
  for (const child of data.children) row(`Subagent · ${child.role ? `${child.role} · ` : ""}${child.taskId}`, child);
  nodes.push(element("h3", "", "By model"));
  if (!data.models.length) nodes.push(element("p", "", data.incomplete ? "Model breakdown unavailable." : "No model usage recorded."));
  for (const item of data.models) row(item.model, item);
  return nodes;
}

export function mountSessionUsage({ $, api, active, report, requestRefresh }) {
  const button = $("session-usage"), dialog = $("usage-dialog"), refresh = $("usage-refresh");
  const status = $("usage-status"), details = $("usage-breakdown");
  let current, nativeId, generation = 0;

  function display(message, summary = "Usage", label = message) {
    status.textContent = message;
    button.textContent = summary;
    button.title = `Session usage: ${label}`;
    button.setAttribute("aria-label", button.title);
  }
  async function load() {
    const ctx = current, nativeSessionId = nativeId, request = ++generation;
    const valid = () => request === generation && active(ctx) && ctx.meta.nativeSessionId === nativeSessionId;
    refresh.disabled = true;
    status.textContent = "Refreshing usage…";
    try {
      const data = await api.request(`/v1/sessions/${encodeURIComponent(ctx.id)}/usage`, {
        nativeSessionId, signal: ctx.controller.signal,
      });
      if (!valid()) return;
      if (data.nativeSessionId !== nativeSessionId) throw new Error("Mismatched session");
      const partial = data.incomplete || data.children.some(child => child.unavailable);
      const { totalTokens, cost } = data.total;
      details.replaceChildren(...breakdown(data));
      display(partial ? "Incomplete usage. Some totals may be missing." : "Usage updated.",
        `Usage ${compact.format(totalTokens)} · ${price(cost, true)}${partial ? "*" : ""}`,
        `${partial ? "Incomplete, " : ""}${count.format(totalTokens)} tokens, estimated ${price(cost)} USD`);
    } catch (error) {
      if (!valid()) return;
      details.replaceChildren();
      if (error.status === 401) return report(error, ctx);
      if (error.status === 403) display("Usage is restricted for this login.");
      else if (error.status === 409) {
        display("Session changed. Refresh usage after reconnecting.");
        requestRefresh(ctx);
      } else display("Usage unavailable. Try refreshing later.");
    } finally {
      if (valid()) refresh.disabled = false;
    }
  }
  button.addEventListener("click", () => {
    if (!current) return;
    dialog.showModal();
    if (!refresh.disabled) void load();
  });
  refresh.addEventListener("click", () => { if (current) void load(); });
  $("usage-close").addEventListener("click", () => dialog.close());

  return (ctx, shellMode) => {
    const id = ctx?.meta.nativeSessionId;
    const target = id && ctx.meta.status === "running" && ctx.ready && !ctx.replacing && !ctx.meta.conversationReplacing
      && (!ctx.state.sessionId || ctx.state.sessionId === id) && active(ctx) ? ctx : null;
    button.hidden = !target || shellMode;
    if (current !== target || nativeId !== id) {
      current = target;
      nativeId = id;
      generation++;
      if (dialog.open) dialog.close();
      details.replaceChildren();
      display("Loading usage…");
      if (current) current.usageDirty = true;
    }
    if (current?.usageDirty) {
      current.usageDirty = false;
      void load();
    }
  };
}
