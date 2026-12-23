import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";

const MAX = 10 * 1024 * 1024;
const FPS = 12;
const failure = (code = "browser_evidence_failed") => Object.assign(new Error(code), { code });
const limit = () => failure("browser_evidence_limit");
const common = ["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-protocol_whitelist", "pipe", "-threads", "1"];

// Bound the encoder and independent decode pass. No filesystem, URL, PATH
// lookup, inherited credentials, shell, stderr or caller-supplied options.
function ffmpeg(file, args, maximum, signal) {
  const child = spawn(file, [...common, ...args], { env: { LANG: "C" }, stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
  const chunks = [];
  let size = 0, failed = false;
  child.on("error", () => { failed = true; });
  child.stdin.on("error", () => { failed = true; });
  child.stdout.on("data", chunk => {
    size += chunk.length;
    if (size > maximum) child.kill("SIGKILL");
    else chunks.push(chunk);
  });
  const done = new Promise((resolve, reject) => child.once("close", code => {
    if (size > maximum) reject(limit());
    else if (failed || code !== 0 || !size) reject(failure());
    else resolve(Buffer.concat(chunks));
  }));
  done.catch(() => {});
  return { stdin: child.stdin, done };
}

export async function validateMedia(file, bytes, frames, signal) {
  const video = frames !== undefined;
  if (bytes.length < 4 || (video ? bytes.length > MAX || bytes.readUInt32BE(0) !== 0x1a45dfa3
    : bytes.length > 600 * 1024 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)) throw failure();
  const check = ffmpeg(file, ["-f", video ? "webm" : "mjpeg", "-i", "pipe:0", "-map", "0:v:0", "-progress", "pipe:1", "-f", "null", "-"],
    65536, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  check.stdin.end(bytes);
  const progress = (await check.done).toString();
  const decoded = Number([...progress.matchAll(/^frame=(\d+)$/gm)].at(-1)?.[1]);
  if (!progress.includes("progress=end") || decoded !== (frames ?? 1)) throw failure();
}

export async function startEncoder(file, dir, signal, onFailure) {
  const path = join(dir, `take-${randomUUID()}.webm`);
  const server = createServer({ allowHalfOpen: true });
  server.maxConnections = 1;
  const lifetime = new AbortController();
  const encoder = ffmpeg(file, ["-fpsprobesize", "0", "-probesize", "32", "-analyzeduration", "0",
    "-f", "image2pipe", "-c:v", "png", "-framerate", String(FPS), "-i", "pipe:0", "-an", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
    "-pix_fmt", "yuv420p", "-c:v", "libvpx", "-threads", "2", "-deadline", "realtime", "-cpu-used", "5", "-b:v", "1000k", "-f", "webm", "pipe:1"], MAX, lifetime.signal);
  let peer, finishing = false, flushTimer;
  function abort(error) {
    if (lifetime.signal.aborted) return;
    clearTimeout(flushTimer);
    lifetime.abort(error);
    server.close(); peer?.destroy();
    onFailure(error);
  }
  encoder.done.then(() => { if (!finishing) abort(failure()); }, abort);
  server.on("error", () => abort(failure()));
  const connected = once(server, "connection", { signal: lifetime.signal }).then(([socket]) => {
    peer = socket;
    server.close(); // unlink immediately, never accept a second producer
    socket.on("error", () => abort(failure()));
    socket.on("end", () => {
      if (!finishing) abort(failure());
      else socket.end();
    });
    socket.pipe(encoder.stdin);
    return once(socket, "data", { signal: lifetime.signal });
  });
  connected.catch(() => {});
  try {
    server.listen(path);
    await once(server, "listening", { signal: AbortSignal.any([signal, lifetime.signal]) });
    return {
      path, args: ["record", "start", path, "--fps", String(FPS)],
      async ready(signal) {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
        timeout.throwIfAborted();
        await Promise.race([connected, once(timeout, "abort").then(() => { throw failure(); })]);
      },
      finish() {
        finishing = true;
        flushTimer = setTimeout(() => abort(failure()), 6000);
      },
      async result(reply, elapsed, signal) {
        const durationMs = Math.round(reply?.frames * 1000 / FPS);
        if (durationMs > 60000) throw limit();
        if (reply?.path !== path || reply.fps !== FPS || !Number.isSafeInteger(reply.frames) || reply.frames < 1
          || Math.abs(durationMs - elapsed) > 1500) throw failure();
        const bytes = await encoder.done;
        clearTimeout(flushTimer);
        await validateMedia(file, bytes, reply.frames, signal);
        return { bytes, durationMs };
      },
      async close() {
        clearTimeout(flushTimer);
        lifetime.abort(); server.close(); peer?.destroy();
        await encoder.done.catch(() => {});
      },
    };
  } catch { abort(failure()); throw failure(); }
}
