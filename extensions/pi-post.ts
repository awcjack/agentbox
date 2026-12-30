import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { brokerConfigured } from "../rpc-runtime/post-client.mjs"

// Decide once, before either transport initializes. A broken broker is never
// permission to open the local mailbox.
export default async function post(pi: ExtensionAPI) {
  const transport = brokerConfigured()
    ? await import("./pi-post-broker.ts")
    : await import("../src/pi-post-legacy.ts")
  return transport.default(pi)
}
