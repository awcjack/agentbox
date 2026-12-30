import assert from "node:assert/strict";
import test from "node:test";
import { findFilePreview, isMarkdownPath, pathBreadcrumb, pathBasename } from "./context-pane.mjs";

test("path helpers", () => {
  assert.equal(isMarkdownPath("docs/architecture.md"), true);
  assert.equal(isMarkdownPath("src/app.mjs"), false);
  assert.equal(pathBasename("docs/a/b.md"), "b.md");
  assert.equal(pathBreadcrumb("docs/architecture.md"), "docs › architecture.md");
});

test("findFilePreview prefers the latest matching write/edit/read", () => {
  const messages = [
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: "docs/a.md", content: "# Old" } }],
    },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "docs/a.md", edits: [{ oldText: "# Old", newText: "# New\n\nBody" }] } }],
    },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "other.ts" } }],
    },
  ];
  const results = new Map([
    ["r1", { toolName: "read", content: [{ type: "text", text: "export {}" }] }],
  ]);
  const preview = findFilePreview(messages, results, "docs/a.md");
  assert.equal(preview.source, "edit");
  assert.match(preview.text, /# New/);
  assert.equal(findFilePreview(messages, results, "other.ts").text, "export {}");
  assert.equal(findFilePreview(messages, results, "missing"), null);
});

test("bulk previews use each completed file's arguments, not the batch status or an older read", () => {
  const files = [
    { path: "a.md", content: "# One" },
    { path: "docs/a.md", content: "# Two" },
    { path: "empty.md", content: "" },
  ];
  const messages = [{ role: "assistant", content: [
    { type: "toolCall", id: "read", name: "read", arguments: { path: "docs/a.md" } },
    { type: "toolCall", id: "batch", name: "bulk_write", arguments: JSON.stringify({ files }) },
  ] }];
  const result = { role: "toolResult", toolCallId: "batch", toolName: "bulk_write", content: "Wrote 3 files",
    details: { files: files.map(({ path }) => ({ path, status: "completed" })) } };
  messages.push(result);
  const results = new Map([["read", { content: "stale" }]]);
  for (const { path, content } of files) {
    assert.deepEqual(findFilePreview(messages, results, path), { path, text: content, source: "write" });
  }
});

test("bulk edit previews require aligned completed outcomes even on partial failure", () => {
  const files = ["done", "failed", "skipped", "mismatched"].map(path => ({ path, edits: [{ newText: path }] }));
  const call = { type: "toolCall", id: "batch", name: "bulk_edit", arguments: { files } };
  const messages = [{ role: "assistant", content: [call] }];
  const result = { isError: true, details: { files: [
    { path: "done", status: "completed" }, { path: "failed", status: "failed" },
    { path: "skipped", status: "skipped" }, { path: "other", status: "completed" },
  ] } };
  const results = new Map([[call.id, result]]);
  assert.deepEqual(findFilePreview(messages, results, "done"), { path: "done", text: "done", source: "edit" });
  for (const { path } of files.slice(1)) assert.equal(findFilePreview(messages, results, path), null);
  result.running = true;
  assert.equal(findFilePreview(messages, results, "done"), null);
  assert.equal(findFilePreview(messages, new Map(), "done"), null);
});

test("live and standalone tool results preview edits before the assistant call is available", () => {
  const file = { path: "notes.txt", edits: [{ newText: "one" }, { newText: "two" }] };
  const batch = { toolName: "bulk_edit", args: { files: [file] }, content: "Completed",
    details: { files: [{ path: file.path, status: "completed" }] } };
  const expected = "--- edit 1 ---\none\n\n--- edit 2 ---\ntwo";
  assert.equal(findFilePreview([], new Map([["batch", batch]]), file.path).text, expected);
  const single = { role: "toolResult", toolCallId: "single", toolName: "edit", args: file, content: "Completed" };
  assert.equal(findFilePreview([single], new Map(), file.path).text, expected);
});
