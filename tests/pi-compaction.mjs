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
const { SettingsManager } = await load("dist/core/settings-manager.js");
const { loadExtensions } = await load("dist/core/extensions/loader.js");
const extension = new URL("../extensions/pi-codex-accounts.ts", import.meta.url).pathname;
const loaded = await loadExtensions([extension], process.cwd());
assert.deepEqual(loaded.errors, []);
const [compactionRequest] = loaded.extensions[0].handlers.get("compaction_request");
const { createFileOps } = await load("dist/core/compaction/utils.js");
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
async function budget(input, maxTokens, reasoning = "high") {
  let limit, effort;
  const result = await provider.streamSimple(model, input, {
    apiKey: fake, transport: "sse", reasoning, maxTokens,
    onPayload(body) {
      effort = body.reasoning?.effort;
      limit = body.max_output_tokens;
      throw new Error("offline payload captured");
    },
  }).result();
  assert.match(result.errorMessage, /offline payload captured/);
  assert.equal(effort, reasoning, "Codex request carries the selected reasoning effort");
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

// Pi keeps the last tool call and *all* of its results together, even when
// each read fits its 50 KiB limit but the batch exceeds keepRecentTokens.
async function checkBatch(count, size, expectPreview, totalTokens = 245000) {
  const manager = SessionManager.inMemory();
  const settings = { enabled: true, keepRecentTokens: 20000, reserveTokens: 16384 };
  const session = Object.create(AgentSession.prototype);
  Object.assign(session, {
    settingsManager: { getCompactionSettings: () => settings }, sessionManager: manager,
    agent: { state: { model }, hasQueuedMessages: () => false }, _entryIdsByMessage: new WeakMap(),
    _resolveIdleWaitIfIdle() {}, _extensionRunner: { hasHandlers: () => false, emit() {} },
    _emit(event) { assert.ifError(event.errorMessage); },
    async _runDefaultCompaction(prep) {
      assert.equal(prep.firstKeptEntryId, callEntry);
      return { ...prep, summary: entries[2].summary };
    },
  });
  manager.appendMessage({ ...entries[2].systemMessage, timestamp: 1 });
  manager.appendMessage({ role: "user", timestamp: 2, content: "Read these files" });
  const calls = Array.from({ length: count }, (_, i) => ({
    type: "toolCall", id: `call_${i}`, name: toolsAdded[i % toolsAdded.length].name, arguments: {},
  }));
  const callEntry = manager.appendMessage({ ...assistant, timestamp: 3, content: calls, stopReason: "toolUse",
    usage: { totalTokens } });
  for (const [i, call] of calls.entries()) {
    manager.appendMessage({ role: "toolResult", toolName: call.name, toolCallId: call.id, timestamp: 4 + i,
      content: [{ type: "text", text: `start${i}${"x".repeat(size - 10)}end${i}` }], isError: false });
  }
  const next = await session._compactBeforeNextAssistantResponse({});
  const messages = convertToLlm(next.messages);
  const output = await budget({ messages });
  console.log(`Batch: ${count} x ${size} chars; max_output_tokens: ${output}`);
  assert.ok(output >= 8192, "parallel reads leave room for the reply");
  const results = messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(results.map((result) => result.toolCallId), calls.map((call) => call.id));
  const branch = manager.getBranch();
  assert.equal(branch.filter((entry) => entry.type === "context_edit").length, expectPreview ? count : 0);
  for (const [i, result] of results.entries()) {
    const raw = branch.find((entry) => entry.message?.toolCallId === result.toolCallId).message.content[0].text;
    assert.equal(raw.length, size, "raw session retains the full read");
    const text = result.content[0].text;
    if (expectPreview) {
      assert.match(text, /Middle omitted/);
      assert.ok(text.startsWith(`start${i}`) && text.endsWith(`end${i}`));
    } else assert.equal(text, raw);
  }
  assert.deepEqual(convertToLlm(buildSessionProjection(branch).messages), messages, "previews survive replay");
}
await checkBatch(2, 100, false);
await checkBatch(2, 51200, false);
await checkBatch(4, 51200, true);
// The session estimates 253400 tokens (below threshold), but the provider
// estimates 268032 and would send max_output_tokens: 16 without compaction.
await checkBatch(8, 51200, true, 151000);

// Exercise Pi's shared manual/automatic path, including both halves of a split turn.
async function checkCompaction(selected, reason, configured, expected) {
  const levels = [];
  const session = Object.create(AgentSession.prototype);
  session.settingsManager = SettingsManager.inMemory({ compaction: { thinkingLevel: configured } });
  loaded.runtime.getSettings = () => session.settingsManager.getSettings();
  session._extensionRunner = { emit(event) {
    assert.equal(event.type, "compaction_request");
    assert.equal(event.model, selected);
    return compactionRequest(event, {});
  } };
  session._modelRuntime = { getAuth: async () => undefined };
  session.agent = {
    state: { model: selected, thinkingLevel: "high" },
    async streamFunction(requestModel, context, options) {
      assert.equal(requestModel, selected);
      if (selected === model) await budget(context, undefined, options.reasoning);
      assert.equal(session.thinkingLevel, "high");
      levels.push(options.reasoning);
      return { result: async () => ({ ...assistant, usage: { input: 10, output: 1, totalTokens: 11,
        cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) };
    },
  };
  const split = reason === "threshold";
  await session._runDefaultCompaction({
    firstKeptEntryId: "4", tokensBefore: 255960, fileOps: createFileOps(),
    messagesToSummarize: [entries[3].message], isSplitTurn: split, turnPrefixMessages: split ? [assistant] : [],
  }, selected, undefined, new AbortController().signal, reason);
  assert.deepEqual(levels, split ? [expected, expected] : [expected], `${selected.provider}/${selected.id} ${reason} ${configured}`);
  assert.equal(session.thinkingLevel, "high");
  assert.equal((await session._getSummarizationRequestAuth(selected)).thinkingLevel, "high", "other summaries inherit");
}
await checkCompaction(model, "manual", undefined, "low");
await checkCompaction({ ...model, provider: "codex-work" }, "threshold", undefined, "low");
await checkCompaction(model, "overflow", undefined, "low");
await checkCompaction(model, "manual", "medium", "medium");
await checkCompaction(model, "manual", "inherit", "high");
await checkCompaction(model, "manual", "off", "high"); // Not supported by Astra.
await checkCompaction({ ...model, id: "gpt-6.2-astra" }, "manual", undefined, "high");
await checkCompaction({ ...model, provider: "proxy" }, "manual", undefined, "high");
await checkCompaction({ ...model, provider: "openai", api: "openai-responses" }, "manual", undefined, "high");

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
