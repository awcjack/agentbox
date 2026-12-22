import type { AgentSession } from "../../core/agent-session.ts";
import type { CustomEntry, SessionEntry } from "../../core/session-manager.ts";
import type { RpcCommand } from "./rpc-types.ts";

const entryType = "agentbox-context-window";

export function isContextWindowEntry(entry: SessionEntry, sessionId: string): entry is CustomEntry<Record<string, unknown>> {
	return entry.type === "custom" && entry.customType === entryType
		&& (entry.data as Record<string, unknown> | undefined)?.sessionId === sessionId;
}

// Only opt in known long-context models, not every model on a provider.
// https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json
// https://developers.openai.com/api/docs/models
const longContext = new Set([
	"gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra",
	"gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
]);

function limits(session: AgentSession) {
	const model = session.model;
	if (!model) return;
	const api = model.provider === "openai" && model.api === "openai-responses";
	const codex = (model.provider === "openai-codex" || model.provider === "codex-work")
		&& model.api === "openai-codex-responses";
	if (!api && !codex) return;
	const supported = longContext.has(model.id) || model.id === "gpt-daybreak-blue-latest"
		|| (api && (model.id === "gpt-5.4" || model.id === "gpt-5.5"));
	if (!supported) return;
	const defaultTokens = session.modelRuntime.getModel(model.provider, model.id)?.contextWindow;
	if (!defaultTokens || !Number.isSafeInteger(defaultTokens) || defaultTokens < 1) return;
	return { defaultTokens, minTokens: Math.min(defaultTokens, 64_000), maxTokens: api ? 1_050_000 : 872_000 };
}

export function contextLimits(session: AgentSession) {
	const range = limits(session);
	if (!range) return;
	return { ...range, usedTokens: session.getContextUsage()?.tokens ?? null };
}

function valid(tokens: unknown, range: NonNullable<ReturnType<typeof limits>>): tokens is number {
	return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= range.minTokens && tokens <= range.maxTokens;
}

// Rebind after extensions and model selection. Never inherit another native session's entries.
export function restoreContextWindow(session: AgentSession) {
	const model = session.model;
	const range = limits(session);
	if (!model || !range) return;
	const entry = session.sessionManager.getEntries().findLast((item) => isContextWindowEntry(item, session.sessionId)
		&& item.data?.provider === model.provider && item.data.modelId === model.id);
	if (entry?.type !== "custom") return;
	const tokens = (entry.data as Record<string, unknown>).tokens;
	if (valid(tokens, range)) session.agent.state.model = { ...model, contextWindow: tokens };
}

export function setContextWindow(session: AgentSession, command: Extract<RpcCommand, { type: "set_context_window" }>) {
	const model = session.model;
	const range = limits(session);
	if (!model || !range || command.provider !== model.provider || command.modelId !== model.id) {
		throw new Error("Context window unavailable or model changed. Refresh and try again.");
	}
	if (!session.isIdle || session.isBashRunning || session.pendingMessageCount) {
		throw new Error("Wait for the session to be idle before changing context.");
	}
	const tokens = command.tokens === null ? range.defaultTokens : command.tokens;
	if (command.tokens !== null && !valid(tokens, range)) {
		throw new Error(`Enter a whole number between ${range.minTokens} and ${range.maxTokens} tokens.`);
	}
	if (tokens === model.contextWindow) return;
	if (tokens < model.contextWindow && (session.getContextUsage()?.tokens ?? 0) >= tokens) {
		throw new Error("This conversation won't fit. Run /compact first, then retry the smaller window.");
	}
	const id = session.sessionManager.appendCustomEntry(entryType, {
		sessionId: session.sessionId, provider: model.provider, modelId: model.id,
		tokens: tokens === range.defaultTokens ? null : tokens,
	});
	// A local copy changes Pi's budgeting without setModel's selection side effects
	// (including resetting Fast), modifying the registry or changing the wire ID.
	session.agent.state.model = { ...model, contextWindow: tokens };
	return session.sessionManager.getEntry(id);
}
