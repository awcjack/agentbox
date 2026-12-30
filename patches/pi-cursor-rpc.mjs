// The pinned npm package ships only a minified bundle. Keep the adaptations
// small and fail the build on source drift rather than silently using stale
// credentials. No extension code is evaluated by the supervisor.
import { readFileSync, writeFileSync } from "node:fs";

const [input, output] = process.argv.slice(2);
let source = readFileSync(input, "utf8");
function replace(needle, replacement) {
  if (!source.includes(needle) || source.indexOf(needle) !== source.lastIndexOf(needle)) {
    throw new Error(`Check pi-cursor RPC integration: expected one ${needle}`);
  }
  source = source.replace(needle, replacement);
}

// Pi calls refreshToken on expiry, but pi-cursor also reads the file directly
// for discovery, usage and retries, and caches a token for streaming. Cover all
// three paths, including its proactive background refresh. Leave explicit
// environment credentials and standalone Pi's normal login lifecycle alone.
replace("async refreshToken(p){let h=await st(p.refresh);", `async refreshToken(p, signal){
  const socket = rpcLoginSocket();
  if (socket) return requestLogin(socket, "cursor", signal);
  let h=await st(p.refresh);`);
replace("async function Mt(e){let t=hn();", `async function Mt(e){
  const socket = cursorLoginSocket();
  if (socket) return { accessToken: (await requestLogin(socket, "cursor")).access, source: "pi_oauth" };
  let t=hn();`);
replace("i=async d=>{if(a(),d?.forceRefresh", `i=async d=>{
  const socket = cursorLoginSocket();
  if (socket) return (await requestLogin(socket, "cursor")).access;
  if(a(),d?.forceRefresh`);

// A sandbox starts with a private empty cache. Don't return the fallback
// catalog while its first live discovery is still pending in the background.
replace("if(!p.force){let b=dt();", "if(!p.force && !(cursorLoginSocket() && !dt())){let b=dt();");
source += `
import { requestLogin, rpcLoginSocket } from "./rpc-codex-auth.ts";
function cursorLoginSocket() {
  return hn() ? undefined : rpcLoginSocket();
}
`;
writeFileSync(output, source);
