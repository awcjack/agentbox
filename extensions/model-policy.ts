import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerModelPolicy(pi: ExtensionAPI) {
  // This is a read-only RPC operation, not a slash command: it must work
  // during streaming without submitting a prompt or gaining write authority.
  pi.on("before_model_list", async (event, ctx) => {
    await ctx.modelRegistry.refresh({
      force: event.refresh,
      signal: AbortSignal.timeout(10_000),
    });
  });

  // Use the actual routed summary model. Never change the session's thinking
  // level or affect branch summaries, ordinary turns or custom compactions.
  pi.on("compaction_request", ({ model, setThinkingLevel }) => {
    const astra = model.api === "openai-codex-responses" && model.id === "gpt-6.3-astra"
      && (model.provider === "openai-codex" || model.provider === "codex-work");
    const level = pi.getSettings().compaction?.thinkingLevel ?? (astra ? "low" : "inherit");
    if (level !== "inherit") setThinkingLevel(level);
  });
}
