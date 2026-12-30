import { createConnection } from "node:net";
import { ModelsError } from "../utils/models-error.ts";
import type { OAuthCredential } from "./types.ts";

// One request per connection, framed by EOF. No credential or path goes to the
// supervisor. Never fall back to refreshing the sandbox's stale private copy.
export async function rpcCodexCredential(path: string, provider: string, signal: AbortSignal): Promise<OAuthCredential> {
	const socket = createConnection({ path, signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]) });
	try {
		socket.end(provider);
		let data = "";
		for await (const chunk of socket.setEncoding("utf8")) {
			data += chunk;
			if (data.length > 65536) throw new Error();
		}
		const { access, expires } = JSON.parse(data);
		if (typeof access !== "string" || !access || !Number.isFinite(expires)) throw new Error();
		return { type: "oauth", access, expires, refresh: "" };
	} catch {
		signal.throwIfAborted();
		throw new ModelsError("oauth", `Could not obtain ${provider} login. Check Pi RPC and /login in Pi Agent, then retry.`);
	} finally {
		socket.destroy();
	}
}
