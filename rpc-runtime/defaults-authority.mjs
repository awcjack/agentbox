// A private descriptor is not authorization to change host-wide defaults.
// Bind each mutation to one explicit RPC slash command, and auto-on to its UI reply.
export function createDefaultsAuthority({ now = Date.now, timeoutMs = 30 * 60_000 } = {}) {
  let grant;
  return {
    command(message) {
      grant = undefined;
      if (typeof message !== "string") return;
      const value = message.trim().replace(/\s+/g, " ");
      let match;
      if ((match = /^\/agentbox-defaults save ([^\s/]+)\/(\S+) (off|minimal|low|medium|high|xhigh|max) (on|off)$/i.exec(value))) {
        grant = { operation: "setDefaults", args: [match[1], match[2], match[3].toLowerCase(), match[4].toLowerCase() === "on"], auto: match[4].toLowerCase() === "on" };
      } else if ((match = /^\/agentbox-defaults model ([^\s/]+)\/(\S+)$/i.exec(value))) {
        grant = { operation: "setModel", args: [match[1], match[2]] };
      } else if (/^\/agentbox-defaults model current$/i.test(value)) {
        grant = { operation: "setModel", args: null };
      } else if ((match = /^\/agentbox-defaults thinking (off|minimal|low|medium|high|xhigh|max)$/i.exec(value))) {
        grant = { operation: "setThinking", args: [match[1].toLowerCase()] };
      } else if ((match = /^\/agentbox-defaults auto (on|off)$/i.exec(value))) {
        grant = { operation: "setAuto", args: [match[1].toLowerCase() === "on"], auto: match[1].toLowerCase() === "on" };
      }
      if (grant) grant.expires = now() + timeoutMs;
    },
    prepareUi(request) {
      if (grant?.auto && request.method === "confirm" && request.title === "Enable auto by default?") {
        grant.confirmationId = request.id;
        return { ...request, message: "WARNING: Future fresh sessions will automatically approve all asks, including arbitrary non-denied shell commands. This is broad authorization, not a sandbox. Managed denials and safety guards still apply. The current session will not change." };
      }
      return request;
    },
    confirm(request, response) {
      if (grant?.auto && typeof grant.confirmationId === "string" && grant.confirmationId === request.id && request.method === "confirm" && request.title === "Enable auto by default?") {
        if (response.confirmed === true) grant.confirmed = true;
        else grant = undefined;
      }
    },
    consume(operation, args) {
      if (!grant || now() >= grant.expires || grant.operation !== operation
        || (grant.args !== null && JSON.stringify(args) !== JSON.stringify(grant.args))
        || (grant.auto && !grant.confirmed)) throw new Error("Defaults write not authorized");
      grant = undefined;
    },
    clear() { grant = undefined; },
  };
}
