// Resolve a file path to preview text from transcript tool calls/results.
// Prefers the latest successful write/edit/read that mentions the path.

import { fileToolEntries, writeText } from "./file-changes.mjs";

const PREVIEW_TOOLS = new Set(["write", "edit", "read", "apply_patch", "patch"]);

function samePath(left, right) {
  if (!left || !right) return false;
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

function resultText(result) {
  if (typeof result?.content === "string") return result.content || null;
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks.filter((block) => block?.type === "text" && block.text).map((block) => block.text).join("\n") || null;
}

function editText(args) {
  const edits = Array.isArray(args?.edits) ? args.edits : null;
  if (edits?.length) {
    return edits.map((entry, index) => {
      const next = entry?.newText ?? entry?.new_string ?? entry?.newString ?? "";
      return edits.length === 1 ? String(next) : `--- edit ${index + 1} ---\n${next}`;
    }).join("\n\n");
  }
  return args?.newText ?? args?.new_string ?? args?.newString ?? null;
}

export function isMarkdownPath(path) {
  return /\.(md|markdown|mdx)$/i.test(String(path || ""));
}

export function pathBasename(path) {
  const value = String(path || "");
  const parts = value.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || value;
}

export function pathBreadcrumb(path) {
  const value = String(path || "").replace(/\\/g, "/");
  const parts = value.split("/").filter(Boolean);
  if (parts.length <= 1) return value;
  return `${parts.slice(0, -1).join(" / ")} › ${parts[parts.length - 1]}`;
}

/** @returns {{ path: string, text: string, source: string } | null} */
export function findFilePreview(messages, resultsMap, targetPath) {
  if (!targetPath) return null;
  const results = new Map(resultsMap instanceof Map ? resultsMap : []);
  for (const message of messages || []) {
    if (message?.role === "toolResult" && message.toolCallId != null) results.set(message.toolCallId, message);
  }
  const seen = new Set();
  let best = null;

  function consider(call, outcome) {
    for (const { name, path, args, result } of fileToolEntries(call, outcome)) {
      if (!PREVIEW_TOOLS.has(name) || !samePath(path, targetPath)) continue;
      // A batch can contain both a.md and docs/a.md. Only fall back to a
      // suffix match when there is no exact path in the transcript.
      if (best?.path === targetPath && path !== targetPath) continue;
      const replacement = name === "write" ? writeText(args) : name === "edit" ? editText(args) : null;
      const text = replacement ?? resultText(result);
      if (typeof text !== "string") continue;
      best = { path, text, source: name };
    }
  }

  for (const message of messages || []) {
    if (message?.role === "toolResult") {
      if (message.toolCallId == null || !seen.has(message.toolCallId)) consider(null, message);
      if (message.toolCallId != null) seen.add(message.toolCallId);
      continue;
    }
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (block?.type !== "toolCall") continue;
      seen.add(block.id);
      consider(block, results.get(block.id));
    }
  }
  // Like the Edited files card, include live results before history refreshes.
  for (const [id, result] of results) if (!seen.has(id)) consider(null, result);
  return best;
}
