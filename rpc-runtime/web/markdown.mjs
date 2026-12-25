import { createMermaidPreview } from "./mermaid-preview.mjs";
import { localDownloadPath } from "./downloads.mjs";

export function safeHref(value) {
  if (typeof value !== "string" || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, "https://workspace.invalid/");
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? value : null;
  } catch { return null; }
}

// Read a Markdown link destination without truncating balanced parentheses,
// escaped spaces, or angle-bracket paths. Never interpret HTML/entities.
function linkDestination(text, start) {
  let i = start;
  const angle = text[i] === "<";
  if (angle) i++;
  let href = "", depth = 0;
  for (; i < text.length && text[i] !== "\n"; i++) {
    const char = text[i];
    if (char === "\\" && i + 1 < text.length && /[\\ ()\[\]]/.test(text[i + 1])) { href += text[++i]; continue; }
    if (angle ? char === ">" : (char === ")" && depth === 0) || /\s/.test(char)) break;
    if (!angle && char === "(") depth++;
    if (!angle && char === ")") depth--;
    href += char;
  }
  const close = text.slice(i).match(angle ? /^>\s*(?:"[^"\n]*"|'[^'\n]*')?\s*\)/ : /^\s*(?:"[^"\n]*"|'[^'\n]*')?\s*\)/);
  if (!href || !close) return null;
  // Literal spaces are allowed only through explicit angle/escaped syntax.
  return { href: href.replace(/ /g, "%20"), end: i + close[0].length };
}

// Only commit matched spans. Unmatched delimiters (including streamed input)
// remain in the text between spans. Code and link destinations are opaque.
export function inlineTokens(text, { fileActions = false } = {}) {
  text = String(text ?? "");
  const spans = [];
  let open = [];
  const pattern = /(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)|\[|\]|\*+|_+/g;
  function collect(first, start, end) {
    const tokens = [];
    for (const span of spans.splice(first)) {
      if (span.start > start) tokens.push({ type: "text", text: text.slice(start, span.start) });
      tokens.push(span.token);
      start = span.end;
    }
    if (start < end) tokens.push({ type: "text", text: text.slice(start, end) });
    return tokens;
  }
  function wrap(index, contentEnd, type, attributes, image = false) {
    const { marker, first, start } = open[index];
    open.length = index;
    const children = collect(first, start + marker.length, contentEnd);
    const label = children.map(child => child.text).join("") || attributes?.path?.split("/").pop() || "";
    let token = { type, text: label, ...attributes };
    if (children.some(child => child.type !== "text")) token.children = children;
    if (marker.length === 3) token = { type: "strong", text: label, children: [token] };
    spans.push({ start: image ? start - 1 : start, end: pattern.lastIndex, token });
  }
  for (let match; (match = pattern.exec(text));) {
    const [marker, ticks, code] = match;
    const before = text[match.index - 1] ?? "", after = text[pattern.lastIndex] ?? "";
    if (ticks) {
      spans.push({ start: match.index, end: pattern.lastIndex, token: { type: "code", text: code } });
      continue;
    }
    if (marker === "]") {
      const index = open.findLastIndex(item => item.marker === "[");
      if (index < 0) continue;
      const { start, first } = open[index];
      const image = text[start - 1] === "!";
      if (after !== "(" || text.slice(start, match.index).includes("\n")) {
        open.splice(index, 1);
        continue;
      }
      const destination = linkDestination(text, pattern.lastIndex + 1);
      // File tokens can only become buttons. Never add sandbox: to safeHref
      // or fetch an image while rendering untrusted assistant Markdown.
      const path = fileActions && destination && localDownloadPath(destination.href, { encoded: true, explicit: true });
      const href = destination && safeHref(destination.href);
      if (destination) pattern.lastIndex = destination.end;
      if ((!path && !href) || (match.index === start + 1 && !(image && path))) {
        // Keep rejected or still-streaming links literal, including the label.
        spans.length = first;
        open.length = index;
        continue;
      }
      if (path) wrap(index, match.index, "file", { path }, image);
      else wrap(index, match.index, "a", { href });
      open = open.filter(item => item.marker !== "["); // Never nest anchors.
      continue;
    }
    if (marker.length > 3 || (marker.startsWith("_") && /\w/.test(before) && /\w/.test(after))) continue;
    // Emphasis may surround a link or be inside its label, but cannot cross it.
    const index = open.findLastIndex(item => item.marker === marker || item.marker === "[");
    if (marker !== "[" && open[index]?.marker === marker && !/\s/.test(before)) {
      wrap(index, match.index, marker.length === 2 ? "strong" : "em");
    } else if (open.length < 16 && (marker === "[" || !/\s/.test(after))) {
      // Bound the depth of the token tree rendered below.
      open.push({ marker, start: match.index, first: spans.length });
    }
  }
  return collect(0, 0, text.length);
}

// Split on unescaped pipes, including optional leading/trailing borders.
function tableCells(line) {
  const cells = [""];
  let pipes = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && i + 1 < line.length) {
      const next = line[++i];
      cells[cells.length - 1] += next === "|" ? next : `\\${next}`;
    } else if (line[i] === "|") { cells.push(""); pipes++; }
    else cells[cells.length - 1] += line[i];
  }
  if (!pipes) return null;
  if (!cells[0].trim()) cells.shift();
  if (cells.length && !cells.at(-1).trim()) cells.pop();
  return cells.map(cell => cell.trim());
}

function tableHeader(line, delimiter = "") {
  const headers = tableCells(line);
  const markers = tableCells(delimiter);
  if (!headers?.length || markers?.length !== headers.length || !markers.every(cell => /^:?-{3,}:?$/.test(cell))) return null;
  return { type: "table", headers, align: markers.map(cell => cell.startsWith(":") ? (cell.endsWith(":") ? "center" : "left") : cell.endsWith(":") ? "right" : null), rows: [] };
}

export function markdownBlocks(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  const startsBlock = (line) => /^(?:\s*$| {0,3}(?:`{3,}|~{3,}|#{1,6} |>|[-*+] |\d+\. |(?:\*\s*){3,}$|(?:-\s*){3,}$|(?:_\s*){3,}$))/.test(line);
  for (let i = 0; i < lines.length;) {
    const line = lines[i++];
    if (!line.trim()) continue;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const content = [];
      const closing = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (i < lines.length && !closing.test(lines[i])) content.push(lines[i++]);
      if (i < lines.length) i++;
      blocks.push({ type: "code", language: fence[2].trim().split(/\s/)[0], text: content.join("\n") });
      continue;
    }
    const heading = /^ {0,3}(#{1,6}) (.*)$/.exec(line);
    if (heading) { blocks.push({ type: `h${heading[1].length}`, text: heading[2] }); continue; }
    if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) { blocks.push({ type: "hr" }); continue; }
    if (/^ {0,3}>/.test(line)) {
      const content = [line.replace(/^ {0,3}> ?/, "")];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) content.push(lines[i++].replace(/^ {0,3}> ?/, ""));
      blocks.push({ type: "blockquote", text: content.join("\n") }); continue;
    }
    const list = /^ {0,3}([-*+]|\d+\.) (.*)$/.exec(line);
    if (list) {
      const ordered = /\d/.test(list[1]);
      const itemPattern = ordered ? /^ {0,3}\d+\. (.*)$/ : /^ {0,3}[-*+] (.*)$/;
      const items = [list[2]];
      let next;
      while (i < lines.length && (next = itemPattern.exec(lines[i]))) { items.push(next[1]); i++; }
      blocks.push({ type: ordered ? "ol" : "ul", start: ordered ? Number.parseInt(list[1], 10) : undefined, items }); continue;
    }
    const table = tableHeader(line, lines[i]);
    if (table) {
      i++; // delimiter row
      while (i < lines.length && !startsBlock(lines[i])) {
        const cells = tableCells(lines[i]);
        if (!cells) break;
        table.rows.push(table.headers.map((_, index) => cells[index] ?? ""));
        i++;
      }
      blocks.push(table);
      continue;
    }
    const content = [line];
    while (i < lines.length && !startsBlock(lines[i]) && !tableHeader(lines[i], lines[i + 1])) content.push(lines[i++]);
    blocks.push({ type: "p", text: content.join("\n") });
  }
  return blocks;
}

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

export async function copyText(text) {
  const focused = document.activeElement;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
  const textarea = element("textarea", "clipboard-copy");
  textarea.value = text; textarea.readOnly = true; textarea.tabIndex = -1;
  try {
    // Run synchronously in the click gesture: this also works on plain HTTP.
    document.body.append(textarea); textarea.focus({ preventScroll: true }); textarea.select();
    textarea.setSelectionRange(0, text.length);
    if (document.execCommand("copy")) return true;
  } catch { /* Try the modern API when legacy copying is unavailable. */ }
  finally {
    textarea.remove();
    if (focused?.isConnected) focused.focus({ preventScroll: true });
    if (selection) { selection.removeAllRanges(); for (const range of ranges) selection.addRange(range); }
  }
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text); return true;
  } catch { return false; }
}

// Preview fenced Markdown through the same text-node-only renderer, never HTML.
// Nested fences stay source-only to keep preview rendering bounded.
// ```mermaid fences get an opt-in chart preview that renders to a data: SVG image.
export function renderMarkdown(source, { previewFences = true, renderMermaidPreview = createMermaidPreview, onFileDownload, onFilePreview } = {}) {
  const root = element("div", "markdown");
  function inline(parent, text) {
    const fileAction = onFilePreview || onFileDownload;
    appendTokens(parent, inlineTokens(text, { fileActions: Boolean(fileAction) }), fileAction);
  }
  function appendTokens(parent, tokens, fileAction) {
    for (const token of tokens) {
      if (token.type === "text") { parent.append(document.createTextNode(token.text)); continue; }
      const filePath = fileAction && (token.type === "file" ? token.path
        : token.type === "code" ? localDownloadPath(token.text) : null);
      const child = element(filePath ? "button" : token.type);
      if (filePath) {
        const actionLabel = onFilePreview ? "Preview" : "Download";
        child.className = onFilePreview ? "file-preview-button" : "file-download";
        child.type = "button";
        child.title = `${actionLabel} workspace file: ${filePath} (maximum 16 MiB)`;
        child.setAttribute("aria-label", `${actionLabel} ${token.text}`);
        child.addEventListener("click", () => fileAction(filePath));
      } else if (token.type === "a") {
        child.href = token.href; child.target = "_blank"; child.rel = "noopener noreferrer";
      }
      // A code-formatted label belongs to the link, not a separate file action.
      if (token.children) appendTokens(child, token.children, token.type === "a" || filePath ? null : fileAction);
      else if (filePath && token.type === "code") child.append(element("code", "", token.text));
      else child.textContent = token.text;
      parent.append(child);
    }
  }
  for (const block of markdownBlocks(source)) {
    if (block.type === "code") {
      const wrapper = element("div", "code-block");
      const heading = element("div", "code-heading");
      heading.append(element("span", "", block.language || "code"));
      const copy = element("button", "text-button", "Copy");
      copy.type = "button";
      copy.addEventListener("click", async () => {
        if (await copyText(block.text)) copy.textContent = "Copied";
        else {
          const range = document.createRange(); range.selectNodeContents(code);
          const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
          copy.textContent = "Selected: copy manually";
        }
        setTimeout(() => { copy.textContent = "Copy"; }, 2500);
      });
      heading.append(copy);
      const pre = element("pre");
      const code = element("code", "", block.text);
      pre.append(code); wrapper.append(heading, pre);
      if (previewFences && /^(?:md|markdown)$/i.test(block.language)) {
        const toggle = element("button", "text-button", "Preview");
        toggle.type = "button";
        toggle.setAttribute("aria-pressed", "false");
        let preview;
        toggle.addEventListener("click", () => {
          if (!preview) {
            preview = renderMarkdown(block.text, { previewFences: false, renderMermaidPreview, onFileDownload, onFilePreview });
            preview.classList.add("markdown-preview");
            wrapper.append(preview);
          }
          const showing = !pre.hidden;
          pre.hidden = showing;
          preview.hidden = !showing;
          toggle.textContent = showing ? "Source" : "Preview";
          toggle.setAttribute("aria-pressed", String(showing));
        });
        heading.append(toggle);
      } else if (previewFences && /^mermaid$/i.test(block.language)) {
        const toggle = element("button", "text-button", "Preview");
        toggle.type = "button";
        toggle.setAttribute("aria-pressed", "false");
        let preview;
        let rendering = false;
        toggle.addEventListener("click", async () => {
          if (rendering) return;
          if (!preview) {
            rendering = true;
            toggle.disabled = true;
            const status = element("div", "mermaid-preview markdown-preview", "Rendering…");
            wrapper.append(status);
            try {
              preview = await renderMermaidPreview(block.text);
              status.replaceWith(preview);
            } catch (error) {
              preview = element("div", "mermaid-preview markdown-preview mermaid-error");
              preview.append(element("p", "", `Mermaid preview failed: ${error?.message || error}`));
              status.replaceWith(preview);
            } finally {
              rendering = false;
              toggle.disabled = false;
            }
          }
          const showing = !pre.hidden;
          pre.hidden = showing;
          preview.hidden = !showing;
          toggle.textContent = showing ? "Source" : "Preview";
          toggle.setAttribute("aria-pressed", String(showing));
        });
        heading.append(toggle);
      }
      root.append(wrapper);
    } else if (block.type === "table") {
      const wrapper = element("div", "markdown-table");
      const table = element("table");
      const head = element("thead");
      const body = element("tbody");
      function row(cells, header = false) {
        const tr = element("tr");
        cells.forEach((text, index) => {
          const cell = element(header ? "th" : "td");
          if (header) cell.scope = "col";
          if (block.align[index]) cell.style.textAlign = block.align[index];
          inline(cell, text);
          tr.append(cell);
        });
        return tr;
      }
      head.append(row(block.headers, true));
      for (const cells of block.rows) body.append(row(cells));
      table.append(head, body);
      wrapper.append(table);
      root.append(wrapper);
    } else {
      const node = element(block.type);
      if (block.items) {
        if (block.type === "ol") node.start = block.start;
        for (const item of block.items) { const li = element("li"); inline(li, item); node.append(li); }
      } else if (block.text !== undefined) inline(node, block.text);
      root.append(node);
    }
  }
  return root;
}

export function imageSource(image) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(image?.mimeType) || typeof image.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) return null;
  return `data:${image.mimeType};base64,${image.data}`;
}
