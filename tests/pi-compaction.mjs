// Offline regression against Pi's real projection, estimator, Codex payload and recovery.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
assert.ok(root, "usage: node tests/pi-compaction.mjs <Pi package directory>");
const load = (path) => import(pathToFileURL(`${root}/${path}`));
const ai = "node_modules/@earendil-works/pi-ai/dist";
const { openaiCodexProvider } = await load(`${ai}/providers/openai-codex.js`);
const { clampMaxTokensToContext } = await load(`${ai}/api/simple-options.js`);
const { estimateContextTokens } = await load(`${ai}/utils/estimate.js`);
const { convertToLlm } = await load("dist/core/messages.js");
const { buildSessionProjection, SessionManager } = await load("dist/core/session-manager.js");
const { AgentSession } = await load("dist/core/agent-session.js");
const provider = openaiCodexProvider();
const model = provider.getModels().find(({ id }) => id === "gpt-6.3-astra");
assert.equal(model.contextWindow, 272000);

// Match the sizes and timestamp ordering, not any actual session data.
const toolsAdded = [348182, 346955, 102825, 16670].map((size, i) => {
  const tool = { name: `fixture${i}`, description: "Synthetic tool", parameters: {
    type: "object", properties: { value: { type: "string", description: "" } },
  } };
  tool.parameters.properties.value.description = "x".repeat(size - JSON.stringify(tool).length);
  return tool;
});
const assistant = { role: "assistant", provider: model.provider, api: model.api, model: model.id,
  content: [{ type: "text", text: "ok" }], timestamp: 2, stopReason: "stop", usage: { totalTokens: 255960 } };
const entries = [
  { type: "message", message: { role: "user", timestamp: 1, content: "u".repeat(82096) } },
  { type: "message", message: assistant },
  { type: "compaction", firstKeptEntryId: "1", tokensBefore: 255960, summary: "s".repeat(45719),
    systemMessage: { role: "system", content: "p".repeat(20087), toolsAdded, timestamp: 3 } },
  { type: "message", message: { role: "user", timestamp: 4, content: "continue" } },
].map((entry, i) => ({ ...entry, id: String(i + 1), parentId: i ? String(i) : null, timestamp: new Date(i + 1).toISOString() }));
const context = { messages: convertToLlm(buildSessionProjection(entries).messages) };
const estimate = estimateContextTokens(context);
assert.equal(estimate.lastUsageIndex, null, "the retained assistant cannot supply usage for the new prefix");
assert.ok(estimate.tokens > model.contextWindow);
const fake = `fake.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.test`;
globalThis.fetch = () => { throw new Error("unexpected network access"); };
async function budget(input, maxTokens) {
  let limit;
  const result = await provider.streamSimple(model, input, {
    apiKey: fake, transport: "sse", reasoning: "high", maxTokens,
    onPayload(body) {
      limit = body.max_output_tokens;
      throw new Error("offline payload captured");
    },
  }).result();
  assert.match(result.errorMessage, /offline payload captured/);
  return limit;
}
const limit = await budget(context);
const adjusted = estimateContextTokens(context, 4).tokens;
console.log(`Estimated input: ${estimate.tokens} (default), ${adjusted} (Codex); max_output_tokens: ${limit}`);
assert.equal(limit, model.contextWindow - adjusted - 4096);
assert.equal(await budget({ messages: [entries[3].message] }), model.maxTokens, "ordinary prompts keep the full budget");
assert.ok(limit >= 16384 && limit <= 32768, "leave room for reasoning and a visible answer");
assert.equal(await budget(context, 512), 512, "respect explicit limits");
assert.equal(clampMaxTokensToContext({ ...model, api: "openai-responses" }, context, 128000), 1);
assert.equal(await budget({ messages: [...context.messages, { ...assistant, timestamp: 5, usage: { totalTokens: 267000 } }] }), 904,
  "provider measurements take precedence");
assert.equal(clampMaxTokensToContext(model, { messages: [...context.messages,
  { ...assistant, timestamp: 5, usage: { totalTokens: model.contextWindow + 1 } }] }, model.maxTokens), 1,
  "never manufacture output room for a measured overflow");
assert.equal(await budget({ messages: [{ role: "user", content: "x".repeat(934500), timestamp: 1 }] }), 904,
  "do not discount non-tool content");

// Exercise the actual omission and recovery path with no older turn to summarize.
for (const failure of [
  { stopReason: "length", content: [{ type: "thinking", thinking: "" }], usage: { input: 179306, output: 16 } },
  { stopReason: "error", errorMessage: "context_length_exceeded", content: [], usage: { input: 0, output: 0 } },
]) {
  const events = [], manager = SessionManager.inMemory();
  const session = Object.create(AgentSession.prototype);
  Object.defineProperty(session, "model", { value: model });
  Object.assign(session, {
    settingsManager: { getCompactionSettings: () => ({ enabled: true, keepRecentTokens: 20000, reserveTokens: 16384 }) },
    sessionManager: manager, agent: { state: {} }, _entryIdsByMessage: new WeakMap(),
    _emit: (event) => events.push(event), _resolveIdleWaitIfIdle() {},
    _extensionRunner: { hasHandlers: (type) => type === "session_compact_failed", emit: (event) => events.push(event) },
  });
  manager.appendMessage(entries[3].message);
  assert.equal(await session._runAutoCompaction("threshold", false), false);
  assert.equal(events.length, 0, "ordinary threshold no-op is not a failure");
  const attempt = { ...assistant, timestamp: 5, ...failure };
  const target = manager.appendMessage(attempt);
  session._refreshFinalizedContext();
  assert.equal(await session._checkCompaction(attempt), false, "never retry the unchanged context");
  const edit = manager.getBranch().at(-1);
  assert.equal(edit.type, "context_edit");
  assert.equal(edit.targetId, target);
  assert.equal(edit.replacement, null);
  assert.deepEqual(session.agent.state.messages.map((m) => m.role), ["user"]);
  assert.deepEqual(events.map((event) => event.type), ["entry_appended", "compaction_end", "session_compact_failed"]);
  for (const event of events.slice(1)) {
    assert.equal(event.willRetry, false);
    assert.match(event.errorMessage, /nothing left to compact/i);
  }
}
