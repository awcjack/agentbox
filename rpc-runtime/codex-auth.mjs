import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Only the packaged provider and the supervisor's own login file participate.
// In particular, never load project config or resolve !command API keys here.
export function codexResolver(root, authPath) {
  let sdk;
  async function load() {
    if (!root?.startsWith("/nix/store/")) throw new Error("Packaged Pi SDK is unavailable");
    const [{ AuthStorage }, { openaiCodexProvider }] = await Promise.all([
      import(pathToFileURL(join(root, "dist/core/auth-storage.js"))),
      import(pathToFileURL(join(root, "node_modules/@earendil-works/pi-ai/dist/providers/openai-codex.js"))),
    ]);
    return { store: AuthStorage.create(authPath), oauth: openaiCodexProvider().auth.oauth };
  }
  return async provider => {
    const { store, oauth } = await (sdk ??= load());
    // Pi's cross-process lock covers the authoritative read, any rotation and
    // its persistence. A disconnected caller must not interrupt that write.
    const login = await store.modify(provider, async current => {
      if (current?.type !== "oauth" || current.expires > Date.now() + 300_000) return undefined;
      return oauth.refresh(current, AbortSignal.timeout(15_000));
    });
    if (login?.type !== "oauth") throw new Error("Codex login unavailable");
    return { access: login.access, expires: login.expires };
  };
}

// A single read-only socket mount also works for delegated Pi processes. The
// request is exactly one provider name followed by EOF, never a path or token.
export async function serveCodexAuth(resolve) {
  const dir = await mkdtemp(join(tmpdir(), "pi-codex-"));
  const path = join(dir, "auth.sock");
  const pending = new Map();
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let provider = "";
    socket.on("data", chunk => {
      provider += chunk.toString("latin1");
      if (provider.length > 12) socket.destroy();
    });
    socket.on("end", async () => {
      if (socket.destroyed || (provider !== "codex-work" && provider !== "openai-codex")) return socket.destroy();
      socket.setTimeout(50_000);
      try {
        if (!pending.has(provider)) {
          pending.set(provider, resolve(provider).finally(() => pending.delete(provider)));
        }
        const { access, expires } = await pending.get(provider);
        socket.end(JSON.stringify({ access, expires }));
      } catch {
        // Never forward OAuth response bodies, filesystem details or SDK errors.
        socket.end();
      }
    });
  });
  server.maxConnections = 64;
  try {
    await new Promise((ready, reject) => {
      server.once("error", reject);
      server.listen(path, ready);
    });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    path,
    async close() {
      await new Promise(done => server.close(done));
      await Promise.allSettled(pending.values());
      await rm(dir, { recursive: true, force: true });
    },
  };
}
