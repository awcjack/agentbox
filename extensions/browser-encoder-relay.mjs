// agent-browser 0.41.2 writes a timed PNG stream to `ffmpeg` on PATH.
// Hand ONLY stdin back to the extension, not daemon-supplied encoder flags.
// The private, single-connection Unix socket also gives the extension direct
// control over the encoder lifetime without exposing a CDP or preview endpoint.
import { createConnection } from "node:net";
import { join } from "node:path";

if (process.argv.length === 3 && process.argv[2] === "-version") process.exit(0);
const path = process.argv.at(-1);
if (!/^take-[a-f0-9-]{36}\.webm$/.test(path.split("/").at(-1)) || path !== join(process.env.TMPDIR, path.split("/").at(-1))) process.exit(1);
const socket = createConnection({ path, allowHalfOpen: true });
const fail = () => process.exit(1);
setTimeout(fail, 65000).unref();
socket.on("error", fail);
process.stdin.on("error", fail);
socket.once("end", () => process.exit(process.stdin.readableEnded ? 0 : 1));
socket.resume();
process.stdin.pipe(socket);
