import { createConnection } from "node:net";
import type { OAuthCredential, Provider } from "@earendil-works/pi-ai";

// One account name per connection, framed by EOF. Never send the private
// credential to the supervisor or fall back to spending its refresh token.
export async function requestLogin(path: string, provider: string, signal?: AbortSignal): Promise<OAuthCredential> {
  const timeout = AbortSignal.timeout(50_000);
  const socket = createConnection({ path, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  try {
    socket.end(provider);
    let data = "";
    for await (const chunk of socket.setEncoding("utf8")) {
      data += chunk;
      if (data.length > 65536) throw new Error();
    }
    const { access, expires, enterpriseUrl } = JSON.parse(data);
    if (typeof access !== "string" || !access || !Number.isFinite(expires)) throw new Error();
    return {
      type: "oauth", access, expires, refresh: "",
      ...(provider === "github-copilot" && typeof enterpriseUrl === "string" ? { enterpriseUrl } : {}),
    };
  } catch {
    signal?.throwIfAborted();
    throw new Error(`Could not obtain ${provider} login. Check Pi RPC and /login in Pi Agent, then retry.`);
  } finally {
    socket.destroy();
  }
}

export function rpcLoginSocket() {
  return process.env.PI_AGENTBOX_RPC === "1" ? process.env.PI_RPC_CODEX_AUTH_SOCKET : undefined;
}

export function withRpcLogin(provider: Provider, path: string): Provider {
  const oauth = provider.auth.oauth;
  if (!oauth) throw new Error(`Missing OAuth provider: ${provider.id}`);
  return {
    ...provider,
    auth: {
      ...provider.auth,
      oauth: {
        ...oauth,
        // Pi checks expiry before toAuth. Only the sandbox's private copy can
        // receive this access-only credential; rotation stays in the supervisor.
        refresh: (_current, signal) => requestLogin(path, provider.id, signal),
        // Recheck even when the local access token has not yet expired: a
        // separate Pi Agent may have logged in or out since the last request.
        toAuth: async () => oauth.toAuth(await requestLogin(path, provider.id)),
      },
    },
  };
}
