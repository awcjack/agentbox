import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRuntime } from "./runtime.mjs";
import { codexResolver } from "./codex-auth.mjs";
import { createPublicCatalog, loadPublicCatalog } from "./public-catalog.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createDiagnosticJournal } from "./diagnostics.mjs";

const configPath = process.env.PI_AGENTBOX_RUNTIME_CONFIG ?? "/etc/agentbox/pi-runtime.json";
let runtime;
// Separate from raw stderr: only the journal's fixed schema is persisted here.
const diagnostics = createDiagnosticJournal({
  path: process.env.PI_RPC_DIAGNOSTIC_LOG_FILE ?? join(homedir(), ".agentbox-logs", "pi-rpc-diagnostics.jsonl"),
  onError: () => process.stderr.write("pi-rpc-runtime diagnostic journal unavailable\n"),
});

try {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const publicCatalog = process.env.PI_RPC_PI_PACKAGE_DIR && process.env.PI_OFFLINE === undefined
    ? createPublicCatalog(() => loadPublicCatalog(process.env.PI_RPC_PI_PACKAGE_DIR)) : undefined;
  const codexAuth = process.env.PI_RPC_PI_PACKAGE_DIR ? codexResolver(process.env.PI_RPC_PI_PACKAGE_DIR) : undefined;
  runtime = createRuntime(config, { spawn, diagnostics, publicCatalog, codexAuth });
  const address = await runtime.listen();
  diagnostics.record("runtime_started");
  process.stderr.write(`pi-rpc-runtime listening on ${address.address}:${address.port}\n`);
} catch (error) {
  diagnostics.record("runtime_startup_failed", { hadError: true });
  await runtime?.close();
  await diagnostics.close();
  process.stderr.write(`pi-rpc-runtime startup failed: ${error.message}\n`);
  process.exitCode = 1;
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  diagnostics.record("runtime_shutdown", { signal });
  process.stderr.write(`pi-rpc-runtime received ${signal}; shutting down\n`);
  try {
    await runtime?.close();
  } catch (error) {
    process.stderr.write(`pi-rpc-runtime shutdown failed: ${error.message}\n`);
    process.exitCode = 1;
  } finally {
    await diagnostics.close();
  }
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
