// OpenCode/Pi TUI parity: a leading ! or !! runs a shell command via RPC bash
// instead of prompting the model. !! excludes the output from model context.
export function bangCommand(text) {
  if (typeof text !== "string") return null;
  const match = /^(!!?)([\s\S]*)$/.exec(text);
  if (!match) return null;
  return {
    command: match[2].replace(/^\s+/, ""),
    excludeFromContext: match[1] === "!!",
  };
}

// Frontend-only End & archive. Exact `/archive` never becomes a model prompt;
// host collector upload remains `/skill:archive-conversation`.
export function archiveCommand(text) {
  return typeof text === "string" && /^\/archive\s*$/.test(text);
}

// The interactive /compact is not in Pi's get_commands catalog. It must be
// sent as its own RPC command, never through prompt/template expansion.
export function compactCommand(text) {
  if (typeof text !== "string" || !/^\/compact(?:\s|$)/.test(text)) return null;
  const customInstructions = text.slice("/compact".length).trim();
  return customInstructions ? { type: "compact", customInstructions } : { type: "compact" };
}

// Only authoritative Pi outcomes can turn an uncertain write into a result.
export function compactionActivity({ busy, uncertain, outcome }) {
  if (busy) return "Compacting conversation...";
  if (uncertain) return "Compaction unconfirmed. Nothing was retried.";
  if (outcome === "succeeded") return "Last compaction: completed";
  if (outcome === "failed") return "Last compaction: failed";
  if (outcome === "aborted") return "Last compaction: cancelled";
  return "";
}

// A successful summary doesn't mean the subsequent model turn succeeded.
export function turnActivity({ compacting, promptPending, bashLabel, streaming, truncated, uncertain, outcome }) {
  if (compacting) return compactionActivity({ busy: true });
  if (promptPending) return "Waiting for Pi to acknowledge the prompt...";
  if (bashLabel) return bashLabel;
  if (streaming) return "Agent is working. You can steer or queue a follow-up.";
  if (truncated) return "Response incomplete: output token limit reached. Check the conversation before continuing.";
  return compactionActivity({ uncertain, outcome }) || "Ready when you are";
}

// Frontend-only file download: the entire argument is one literal absolute
// path, not shell syntax. Recognized invalid commands must never reach Pi.
export function downloadCommand(text) {
  if (typeof text !== "string" || !/^\/download(?:\s|$)/.test(text)) return null;
  const usage = { error: "Usage: /download /absolute/workspace/path (one file; optional matching quotes for spaces)." };
  let path = text.slice("/download".length).trim();
  if (!path || /[\x00-\x1f\x7f]/.test(text)) return usage;
  if (path.startsWith('"') || path.startsWith("'")) {
    if (path.length < 2 || path.at(-1) !== path[0]) return usage;
    path = path.slice(1, -1);
  }
  if (!path.startsWith("/") || path.startsWith("//") || path.endsWith("/") || path.length > 4096) return usage;
  return { path };
}

// Only complete an initial slash command, never prose, selected text, or a
// command's ordinary arguments. Auto has explicit, discoverable mode arguments.
export function commandQuery(text, start = text.length, end = start) {
  if (start !== end || end !== text.length) return null;
  if (/^\/[A-Za-z0-9_:/.-]*$/.test(text) || /^\/auto (?:on|off|status)?$/.test(text)
    || /^\/auto (?:o|of|s|st|sta|stat|statu)$/.test(text)) return text.slice(1).toLowerCase();
  return null;
}

export function commandSuggestions(text, commands, { compactAllowed = false } = {}) {
  if (commandQuery(text) === null) return [];
  const query = text.slice(1).toLowerCase();
  const known = new Map();
  // Always advertise local actions; the Pi catalog must not replace them.
  known.set("archive", {
    name: "archive",
    description: "End and archive this session (stops Pi; keeps history under Archived).",
  });
  known.set("download", {
    name: "download",
    description: "Download one file by full workspace path (no model prompt or shell command).",
  });
  if (compactAllowed) known.set("compact", {
    name: "compact",
    description: "Summarize older conversation context. Optionally add summary instructions.",
  });
  for (const command of Array.isArray(commands) ? commands.slice(0, 2000) : []) {
    if (!command || typeof command.name !== "string" || !/^[A-Za-z0-9_:/.-]{1,200}$/.test(command.name) || command.name === "compact") continue;
    if (!known.has(command.name)) known.set(command.name, {
      name: command.name,
      description: typeof command.description === "string" ? command.description.slice(0, 300) : "",
    });
  }
  // Do not advertise /auto on an older Pi process that does not register it.
  if (known.has("auto")) {
    known.set("auto on", { name: "auto on", description: "Enable auto-approval for this session; unresolved calls still ask you." });
    known.set("auto off", { name: "auto off", description: "Disable auto-approval and use normal permission rules." });
    known.set("auto status", { name: "auto status", description: "Show the current auto-permission mode." });
  }
  return [...known.values()].filter((command) => command.name.toLowerCase().startsWith(query))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 12);
}

// Billing-affecting state is authoritative only when supplied by metadata.
export function fastModeControl(mode, { supported = false, writable = false, refreshing = false } = {}) {
  return {
    disabled: !supported || !writable || refreshing || mode?.available !== true || typeof mode?.enabled !== "boolean",
    pressed: mode?.enabled === true,
    text: refreshing ? "Fast: refreshing..." : !mode ? "Fast: unknown" : !mode.available ? "Fast: unavailable" : mode.enabled ? "Fast: on" : "Fast: off",
    help: refreshing ? "Waiting for confirmed session metadata..." : !mode ? "This process has not reported fast-mode support. Start an updated Pi process to use this option." : !mode.available || !supported ? "OpenAI fast mode is unavailable in this session." : "Applies to the next model request, not one already in flight. New parent sessions start off; subagents inherit this session's mode when spawned. No chat draft or attachments are sent.",
  };
}
