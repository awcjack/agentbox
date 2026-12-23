import { pathToFileURL } from 'node:url';

const providers = ['openai', 'openai-codex'];

// Never seed from the host's models-store.json: it can contain personalized
// catalogs. Only this supervisor's unauthenticated Pi client can publish here.
export async function loadPublicCatalog(root) {
  if (!root?.startsWith('/nix/store/')) throw new Error('Packaged Pi SDK is unavailable');
  const load = path => import(pathToFileURL(`${root}/${path}`).href);
  const [{ ModelRuntime }, { InMemoryCodingAgentModelsStore }, { InMemoryCredentialStore }] = await Promise.all([
    load('dist/core/model-runtime.js'), load('dist/core/models-store.js'),
    load('node_modules/@earendil-works/pi-ai/dist/index.js'),
  ]);
  const modelsStore = new InMemoryCodingAgentModelsStore();
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, modelsStore, refreshOnCreate: false,
  });
  return async signal => {
    await runtime.refresh({ providers, signal });
    const entries = {};
    for (const provider of providers) {
      const entry = await modelsStore.read(provider);
      if (entry?.lastModified !== undefined) entries[provider] = entry;
    }
    if (Object.keys(entries).length) return Buffer.from(JSON.stringify(entries));
  };
}

// One stale-while-revalidate snapshot per supervisor. Pi owns TTL and ETags;
// the short cooldown here also bounds repeated failures on a busy server.
export function createPublicCatalog(load, now = Date.now) {
  let refresh, snapshot, pending, next = 0;
  return {
    seed() {
      if (!pending && now() >= next) {
        next = now() + 300_000;
        pending = (async () => {
          refresh ??= await load();
          const bytes = await refresh(AbortSignal.timeout(10_000));
          if (bytes && bytes.length <= 2 * 1024 * 1024) snapshot = bytes;
        })().catch(() => { /* Best effort: retain the previous snapshot. */ })
          .finally(() => { pending = undefined; });
      }
      return snapshot;
    },
  };
}
