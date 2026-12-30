import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Cursor is an extension, not a Pi builtin. Mirror pi-cursor's exchange and
// expiry skew without executing extension code or model discovery under lock.
async function refreshCursor(current, signal) {
  if (!current.refresh) throw new Error("Missing Cursor login");
  const response = await fetch("https://api2.cursor.sh/auth/exchange_user_api_key", {
    method: "POST", redirect: "error", signal, body: "{}",
    headers: { Authorization: `Bearer ${current.refresh}`, "Content-Type": "application/json" },
  });
  if (!response.ok) throw new Error("Cursor refresh failed");
  const { accessToken: access, refreshToken } = await response.json();
  if (typeof access !== "string" || !access.trim() || (refreshToken !== undefined && typeof refreshToken !== "string")) {
    throw new Error("Invalid Cursor refresh response");
  }
  let expires = Date.now() + 3_600_000;
  const parts = access.split(".");
  if (parts.length === 3) {
    try {
      const { exp } = JSON.parse(Buffer.from(parts[1], "base64url").toString());
      if (Number.isFinite(exp)) expires = exp * 1000 - 300_000;
    } catch { /* Opaque tokens use the extension's one-hour fallback. */ }
  }
  return { type: "oauth", access, refresh: refreshToken || current.refresh, expires };
}

// The packaged SDK, not the socket caller, defines the provider allowlist.
// Never load project config, run third-party extensions or resolve !command keys.
export function oauthResolver(root, authPath) {
  let sdk;
  async function load() {
    if (!root?.startsWith("/nix/store/")) throw new Error("Packaged Pi SDK is unavailable");
    const [{ AuthStorage }, { builtinProviders }] = await Promise.all([
      import(pathToFileURL(join(root, "dist/core/auth-storage.js"))),
      import(pathToFileURL(join(root, "node_modules/@earendil-works/pi-ai/dist/providers/all.js"))),
    ]);
    const providers = new Map();
    for (const { id, auth } of builtinProviders()) {
      if (auth.oauth) providers.set(id, auth.oauth);
    }
    providers.set("codex-work", providers.get("openai-codex"));
    providers.set("cursor", { refresh: refreshCursor });
    return { store: AuthStorage.create(authPath), providers };
  }
  return async provider => {
    const { store, providers } = await (sdk ??= load());
    const oauth = providers.get(provider);
    if (!oauth) throw new Error("Unsupported OAuth provider");
    // Pi's cross-process lock covers the authoritative read, any rotation and
    // its persistence. A disconnected caller must not interrupt that write.
    const login = await store.modify(provider, async current => {
      // Match Pi's five-minute minimum validity for all stored OAuth logins.
      if (current?.type !== "oauth" || current.expires > Date.now() + 300_000) return undefined;
      return oauth.refresh(current, AbortSignal.timeout(15_000));
    });
    if (login?.type !== "oauth") throw new Error("OAuth login unavailable");
    return publicLogin(provider, login);
  };
}

// Whitelist response fields even if a resolver later returns the full login.
// Copilot needs its current enterprise domain to select the correct API host.
function publicLogin(provider, { access, expires, enterpriseUrl }) {
  if (typeof access !== "string" || !access || !Number.isFinite(expires)) throw new Error("Invalid login");
  return provider === "github-copilot" && typeof enterpriseUrl === "string"
    ? { access, expires, enterpriseUrl } : { access, expires };
}

// A single read-only socket mount also works for delegated Pi processes. The
// request is exactly one provider name followed by EOF, never a path or token.
export async function serveOAuth(resolve) {
  const dir = await mkdtemp(join(tmpdir(), "pi-oauth-"));
  const path = join(dir, "auth.sock");
  const pending = new Map();
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let provider = "";
    socket.on("data", chunk => {
      provider += chunk.toString("latin1");
      if (provider.length > 64) socket.destroy();
    });
    socket.on("end", async () => {
      if (socket.destroyed || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider)) return socket.destroy();
      socket.setTimeout(50_000);
      try {
        if (!pending.has(provider)) {
          pending.set(provider, resolve(provider).finally(() => pending.delete(provider)));
        }
        socket.end(JSON.stringify(publicLogin(provider, await pending.get(provider))));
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
