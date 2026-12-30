// Full published catalogs, not a pinned set of model IDs. All state and HTTP are
// synthetic; no real credentials, model requests or external network are used.
import assert from "node:assert/strict";
import { loadPublicCatalog } from "../rpc-runtime/public-catalog.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
assert.ok(root, "usage: pi-openai-catalog-refresh.mjs <pi package directory>");
const load = (path) => import(pathToFileURL(`${root}/${path}`));
const directory = await mkdtemp(join(tmpdir(), "pi-public-catalogs-"));
const savedEnv = { PI_AGENTBOX_RPC: process.env.PI_AGENTBOX_RPC, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
const originalFetch = globalThis.fetch;
process.env.PI_CODING_AGENT_DIR = directory;
delete process.env.PI_OFFLINE;
delete process.env.PI_AGENTBOX_RPC;
const extensions = [];
try {
  const { builtinProviders, getBuiltinModelDataGeneratedAt } = await load("node_modules/@earendil-works/pi-ai/dist/providers/all.js");
  const { InMemoryCredentialStore } = await load("node_modules/@earendil-works/pi-ai/dist/index.js");
  const { ModelRuntime, ModelRegistry } = await load("dist/index.js");
  const { FileModelsStore } = await load("dist/core/models-store.js");
  const { loadExtensions } = await load("dist/core/extensions/loader.js");
  const providers = ["openai", "openai-codex"];
  const native = (provider) => builtinProviders().find((entry) => entry.id === provider);
  const generatedAt = getBuiltinModelDataGeneratedAt();
  const extension = new URL("../extensions/pi-codex-accounts.ts", import.meta.url).pathname;
  const store = new FileModelsStore(join(directory, "models-store.json"));
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("codex-work", async () => ({ type: "oauth", access: "offline-fixture",
    refresh: "never-refresh-this", expires: 0 }));
  // An expired work-only login must not trigger OAuth to fetch public metadata.
  const models = (provider, version = 1) => Array.from({ length: 3 }, (_, index) => ({
    ...native(provider).getModels()[0], id: `unbundled-${version}-${index}`, name: `Published ${version}/${index}`,
    contextWindow: 123000 + index, maxTokens: 12000 + index,
  }));
  const extras = [
    { ...native("openai").getAllModels().find((model) => model.type === "classifier"),
      id: "new-classifier", type: "classifier", provider: "openai", api: "openai-decisions" },
    { id: "new-image", type: "image", provider: "openai", api: "openai-images",
      name: "Image fixture", baseUrl: "https://api.openai.com/v1", input: ["text"], output: ["image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ];
  const requests = [];
  let version = 1;
  let mode = "ok";
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://pi.dev", "catalogs never call provider/auth endpoints");
    const provider = url.pathname.split("/").at(-1);
    assert.ok(providers.includes(provider), `unexpected catalog: ${url}`);
    assert.equal(url.searchParams.get("types"), "chat,image,classifier");
    const headers = new Headers(init?.headers);
    assert.equal(headers.has("authorization"), false, "no account credentials in public requests");
    requests.push({ provider, headers });
    if (mode === "unavailable") return new Response("unavailable", { status: 503 });
    if (mode === "cancel") return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
    if (mode === "unchanged") return new Response(null, { status: 304 });
    return new Response(JSON.stringify([...models(provider, version), ...(provider === "openai" ? extras : [])]), {
      headers: { "content-type": "application/json", etag: `"catalog-${provider}-${version}"`,
        "last-modified": new Date(generatedAt + version * 60_000).toUTCString() },
    });
  };
  async function bootstrap() {
    const loaded = await loadExtensions([extension], directory);
    assert.deepEqual(loaded.errors, []);
    extensions.push(loaded);
    const alias = loaded.runtime.pendingNativeProviderRegistrations.find(({ provider }) => provider.id === "codex-work")?.provider;
    assert.ok(alias, "work provider registered before initial model selection");
    return { loaded, alias };
  }
  // A cold managed RPC must not wait for a public fetch, even without a seed.
  process.env.PI_AGENTBOX_RPC = "1";
  const cold = await bootstrap();
  assert.ok(cold.alias.getModels().length > 0);
  assert.equal(requests.length, 0);
  delete process.env.PI_AGENTBOX_RPC;
  // No native login exists. Both complete catalogs must still be fetched and
  // persisted before selecting CLI/default/restored models.
  const { loaded, alias } = await bootstrap();
  assert.deepEqual(requests.map(({ provider }) => provider).sort(), providers);
  for (const provider of providers) {
    const cached = await store.read(provider);
    assert.deepEqual(cached.models, [...models(provider), ...(provider === "openai" ? extras : [])]);
    assert.ok(cached.checkedAt > 0);
    assert.equal(cached.etag, `"catalog-${provider}-1"`);
  }
  for (const model of models("openai-codex")) {
    assert.deepEqual(alias.getModels().find(({ id }) => id === model.id), { ...model, provider: "codex-work" });
  }
  // A fresh cache avoids a second download on the next process startup.
  await bootstrap();
  assert.equal(requests.length, 2);
  const runtime = await ModelRuntime.create({ credentials, allowModelNetwork: false });
  const registry = new ModelRegistry(runtime);
  const register = (provider) => runtime.registerNativeProvider(provider, { refresh: false });
  loaded.runtime.registerNativeProvider = register;
  register(alias);
  await registry.refresh({ allowNetwork: false });
  for (const handler of loaded.extensions[0].handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, { modelRegistry: registry });
  }
  await registry.refresh({ allowNetwork: false });
  const assertModels = (currentVersion) => {
    for (const provider of providers) {
      for (const model of models(provider, currentVersion)) assert.deepEqual(registry.find(provider, model.id), model);
    }
    assert.deepEqual(registry.getAll().filter((model) => model.provider === "codex-work"),
      registry.getProvider("openai-codex").getModels().map((model) => ({ ...model, provider: "codex-work" })));
    for (const model of models("openai-codex", currentVersion)) {
      assert.ok(registry.getAvailable().some((entry) => entry.provider === "codex-work" && entry.id === model.id));
    }
    assert.equal(runtime.hasConfiguredAuth("openai-codex"), false, "public metadata does not grant model access");
  };
  assertModels(1);
  assert.ok(runtime.getModelsOfType("classifier", "openai").some((model) => model.id === "new-classifier"));
  assert.ok(runtime.getModelsOfType("image", "openai").some((model) => model.id === "new-image"));
  // Force Refresh bypasses the TTL and discovers arbitrary future IDs in both
  // catalogs; the work alias updates without its own login/catalog fetch.
  version = 2;
  const [beforeList] = loaded.extensions[0].handlers.get("before_model_list");
  const picker = { modelRegistry: { async refresh(options) {
    assert.ok(options.signal instanceof AbortSignal);
    const result = await registry.refresh({ ...options, providers });
    assert.equal(result.errors.size, 0);
  } } };
  await beforeList({ refresh: false }, picker);
  assert.equal(requests.length, 2, "ordinary picker reads respect the TTL");
  await beforeList({ refresh: true }, picker);
  assert.equal(requests.length, 4);
  assertModels(2);
  for (const { provider, headers } of requests.slice(-2)) {
    assert.equal(headers.get("if-none-match"), `"catalog-${provider}-1"`);
    assert.deepEqual((await store.read(provider)).models.filter((model) => model.type !== "image" && model.type !== "classifier"), models(provider, 2));
  }
  mode = "unchanged";
  const revalidated = await registry.refresh({ providers, force: true });
  assert.equal(revalidated.errors.size, 0);
  assertModels(2);
  // A stale disk cache is revalidated on cold startup without an explicit force.
  for (const provider of providers) {
    await store.write(provider, { ...await store.read(provider), checkedAt: 0 });
  }
  mode = "ok";
  const beforeStale = requests.length;
  process.env.PI_AGENTBOX_RPC = "1";
  const seeded = await bootstrap();
  assert.ok(seeded.alias.getModels().some(model => model.id === "unbundled-2-0"));
  assert.equal(requests.length, beforeStale, "stale models are immediately usable in RPC");
  delete process.env.PI_AGENTBOX_RPC;
  await bootstrap();
  assert.equal(requests.length, beforeStale + 2);
  for (const provider of providers) assert.ok((await store.read(provider)).checkedAt > 0);
  // The supervisor does not reuse the CLI cache or auth; its fresh public
  // snapshot is a Pi-compatible store and Pi's TTL avoids redundant fetches.
  version = 3;
  const publish = await loadPublicCatalog(root);
  const beforePublish = requests.length;
  const seed = JSON.parse(await publish(AbortSignal.timeout(2000)));
  assert.deepEqual(Object.keys(seed), providers);
  assert.deepEqual(seed["openai-codex"].models, models("openai-codex", 3));
  assert.deepEqual((await store.read("openai-codex")).models, models("openai-codex", 2));
  assert.deepEqual(JSON.parse(await publish(AbortSignal.timeout(2000))), seed);
  assert.equal(requests.length, beforePublish + 2);
  mode = "unavailable";
  const failed = await registry.refresh({ providers, force: true, signal: AbortSignal.timeout(2_000) });
  assert.ok(failed.errors.size > 0 || failed.aborted);
  assertModels(2);
  mode = "cancel";
  // AbortSignal.timeout is unref'ed; a mocked fetch has no socket to keep Node alive.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    assert.equal((await registry.refresh({ providers, force: true, signal: AbortSignal.timeout(100) })).aborted, true);
  } finally {
    clearInterval(keepAlive);
  }
  assertModels(2);
  // Cache survives a process restart in strict offline mode, even if stale.
  for (const provider of providers) {
    await store.write(provider, { ...await store.read(provider), checkedAt: 0 });
  }
  process.env.PI_OFFLINE = "1";
  const beforeOffline = requests.length;
  const offline = await bootstrap();
  for (const model of models("openai-codex", 2)) assert.ok(offline.alias.getModels().some(({ id }) => id === model.id));
  const offlineRuntime = await ModelRuntime.create({ credentials, allowModelNetwork: true });
  await offlineRuntime.refresh({ providers, force: true });
  for (const provider of providers) {
    for (const model of models(provider, 2)) assert.deepEqual(offlineRuntime.getModel(provider, model.id), model);
  }
  assert.equal(requests.length, beforeOffline, "PI_OFFLINE forbids requests even with force");
  // User metadata remains authoritative over the persisted public catalog.
  await writeFile(join(directory, "models.json"), JSON.stringify({ providers: {
    "openai-codex": { modelOverrides: { "unbundled-2-0": { name: "User native" } } },
    "codex-work": { modelOverrides: { "unbundled-2-0": { name: "User work" } } },
  } }));
  const overridden = await bootstrap();
  assert.equal(overridden.alias.getModels().find(({ id }) => id === "unbundled-2-0").name, "User native");
  register(overridden.alias);
  await registry.refresh({ allowNetwork: false });
  assert.equal(registry.find("openai-codex", "unbundled-2-0").name, "User native");
  assert.equal(registry.find("codex-work", "unbundled-2-0").name, "User work");
  console.log("Public OpenAI/Codex catalogs: full fetch/cache, work-only login, cold start, TTL/ETag, force, live alias, failure/cancel, offline restart and user overlays passed");
} finally {
  globalThis.fetch = originalFetch;
  for (const loaded of extensions) {
    for (const handler of loaded.extensions[0]?.handlers.get("session_shutdown") ?? []) await handler({}, {});
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
}
