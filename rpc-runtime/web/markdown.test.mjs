import test from "node:test";
import assert from "node:assert/strict";
import { imageSource, inlineTokens, markdownBlocks, renderMarkdown, safeHref } from "./markdown.mjs";

test("markdown recognizes headings, paragraphs, lists, quotes, and rules", () => {
  assert.deepEqual(markdownBlocks("# Hello\n\nA paragraph\nwith a second line\n\n- one\n- two\n\n3. three\n4. four\n\n> quoted\n> again\n\n---"), [
    { type: "h1", text: "Hello" }, { type: "p", text: "A paragraph\nwith a second line" },
    { type: "ul", start: undefined, items: ["one", "two"] }, { type: "ol", start: 3, items: ["three", "four"] },
    { type: "blockquote", text: "quoted\nagain" }, { type: "hr" },
  ]);
});

test("fenced code preserves raw code and incomplete streaming fences", () => {
  assert.deepEqual(markdownBlocks('```html\n<script>alert("x")</script>\n```'), [{ type: "code", language: "html", text: '<script>alert("x")</script>' }]);
  assert.deepEqual(markdownBlocks("~~~~js\nconst x = 1;\n~~~\nstill code"), [{ type: "code", language: "js", text: "const x = 1;\n~~~\nstill code" }]);
  assert.deepEqual(markdownBlocks("```js\nconst unfinished ="), [{ type: "code", language: "js", text: "const unfinished =" }]);
  assert.deepEqual(markdownBlocks("````md\n```\n````\nDone"), [{ type: "code", language: "md", text: "```" }, { type: "p", text: "Done" }]);
});

test("pipe tables support borders, alignment, escaped pipes, and uneven rows", () => {
  assert.deepEqual(markdownBlocks("Intro\n| Setting | Value |\n|---|---|\n| Type | CLI Tool / MCP stdio |\n| Binary | `/run/current-system/sw/bin/oracle-use-brian-ops-mcp` |\n\nDone"), [
    { type: "p", text: "Intro" },
    { type: "table", headers: ["Setting", "Value"], align: [null, null], rows: [["Type", "CLI Tool / MCP stdio"], ["Binary", "`/run/current-system/sw/bin/oracle-use-brian-ops-mcp`"]] },
    { type: "p", text: "Done" },
  ]);
  assert.deepEqual(markdownBlocks("Left | Center | Right\r\n:--- | :---: | ---:\r\n a\\|b | `c\\|d` | e | ignored\r\n| short |\r\n# Next"), [
    { type: "table", headers: ["Left", "Center", "Right"], align: ["left", "center", "right"], rows: [["a|b", "`c|d`", "e"], ["short", "", ""]] },
    { type: "h1", text: "Next" },
  ]);
});

test("invalid or streaming table delimiters remain text; fenced tables remain code", () => {
  for (const text of ["a | b\n--- | --", "a | b\n--- | --- | ---", "a | b\nnot | a delimiter"]) {
    assert.deepEqual(markdownBlocks(text), [{ type: "p", text }]);
  }
  assert.equal(markdownBlocks("| a |\n|---|")[0].type, "table");
  assert.deepEqual(markdownBlocks("```md\n| a |\n|---|\n```"), [{ type: "code", language: "md", text: "| a |\n|---|" }]);
});

test("tables render semantic safe DOM with inline formatting and alignment", () => {
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.style = {}; }
    append(...nodes) { this.children.push(...nodes); }
    set innerHTML(_value) { throw new Error("Unsafe HTML assignment"); }
  }
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new Node(tag), createTextNode: text => Object.assign(new Node("#text"), { textContent: text }) };
  const all = node => [node, ...node.children.flatMap(all)];
  try {
    const nodes = all(renderMarkdown("| **Setting** | Value |\n|:---|---:|\n| `<script>` | [bad](javascript:evil) |\n| <img src=x onerror=evil> | [docs](https://example.com) |"));
    for (const tag of ["table", "thead", "tbody", "strong", "code"]) assert.ok(nodes.some(node => node.tag === tag));
    assert.equal(nodes.filter(node => node.tag === "tr").length, 3);
    assert.deepEqual(nodes.filter(node => node.tag === "th").map(node => [node.scope, node.style.textAlign]), [["col", "left"], ["col", "right"]]);
    assert.equal(nodes.filter(node => node.tag === "td").length, 4);
    assert.ok(nodes.some(node => node.textContent === "<img src=x onerror=evil>"));
    assert.ok(!nodes.some(node => ["script", "img"].includes(node.tag)));
    assert.deepEqual(nodes.filter(node => node.tag === "a").map(node => node.href), ["https://example.com"]);
  } finally { globalThis.document = previous; }
});

test("inline formatting is limited to explicit safe token types", () => {
  assert.deepEqual(inlineTokens("a **bold** _italic_ `code` [docs](https://example.com)"), [
    { type: "text", text: "a " }, { type: "strong", text: "bold" }, { type: "text", text: " " },
    { type: "em", text: "italic" }, { type: "text", text: " " }, { type: "code", text: "code" },
    { type: "text", text: " " }, { type: "a", text: "docs", href: "https://example.com" },
  ]);
  assert.deepEqual(inlineTokens("<img src=x onerror=alert(1)>"), [{ type: "text", text: "<img src=x onerror=alert(1)>" }]);
  assert.deepEqual(inlineTokens("`[x](javascript:alert)`"), [{ type: "code", text: "[x](javascript:alert)" }]);
  assert.deepEqual(inlineTokens(null), []);
});

test("link labels allow brackets in code, but never wrap other links", () => {
  const tokens = inlineTokens("array_item [`a[0]`](https://host/a_b) [outer [inner](https://host)](https://other)");
  assert.deepEqual(tokens, [
    { type: "text", text: "array_item " },
    { type: "a", text: "a[0]", href: "https://host/a_b", children: [{ type: "code", text: "a[0]" }] },
    { type: "text", text: " [outer " },
    { type: "a", text: "inner", href: "https://host" },
    { type: "text", text: "](https://other)" },
  ]);
});

test("untrusted links reject executable schemes and control-character obfuscation", () => {
  for (const value of ["javascript:alert(1)", "JaVaScRiPt:evil", "data:text/html,evil", "vbscript:evil", "file:///etc/passwd", "blob:https://example.com/x", "java\nscript:evil", "\tjavascript:evil", "https://example.com/ bad", "https://example.com/\0bad"]) assert.equal(safeHref(value), null, value);
  for (const value of ["https://example.com/a?b=c&d=e", "http://100.64.1.2", "/docs", "./file", "#heading", "mailto:user@example.com"]) assert.equal(safeHref(value), value);
  assert.equal(inlineTokens("[bad](javascript:evil)")[0].type, "text");
});

test("image sources allow base64 raster data only, not SVG or arbitrary URLs", () => {
  assert.equal(imageSource({ mimeType: "image/png", data: "aGVsbG8=" }), "data:image/png;base64,aGVsbG8=");
  for (const image of [{ mimeType: "image/svg+xml", data: "PHN2Zz4=" }, { mimeType: "text/html", data: "aGVsbG8=" }, { mimeType: "image/png", data: "https://evil.invalid/image" }, { mimeType: "image/png", data: '\" onerror=evil' }, null]) assert.equal(imageSource(image), null);
});

test("markdown treats HTML, entities, and image markup as text, never raw DOM", () => {
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.textContent = ""; }
    append(...nodes) { this.children.push(...nodes); }
    addEventListener() {}
    set innerHTML(_value) { throw new Error("Unsafe HTML assignment"); }
  }
  const previous = globalThis.document;
  globalThis.document = { createElement: (tag) => new Node(tag), createTextNode: (text) => Object.assign(new Node("#text"), { textContent: text }) };
  try {
    const root = renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=evil>\n\n&amp; [bad](javascript:evil)\n\n[docs](https://example.com)\n\n```html\n<iframe src=evil>\n```');
    const nodes = [];
    function visit(node) { nodes.push(node); node.children.forEach(visit); }
    visit(root);
    assert.ok(nodes.some((node) => node.textContent === "<script>alert(1)</script>"));
    assert.ok(nodes.some((node) => node.textContent === "<iframe src=evil>"));
    assert.ok(!nodes.some((node) => ["script", "iframe", "img"].includes(node.tag)));
    const links = nodes.filter((node) => node.tag === "a");
    assert.equal(links.length, 1);
    assert.equal(links[0].href, "https://example.com");
    assert.equal(links[0].rel, "noopener noreferrer");
    assert.equal(links[0].target, "_blank");
  } finally { globalThis.document = previous; }
});

test("fenced Markdown preview is opt-in, reversible, and uses only safe DOM", () => {
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.textContent = ""; this.hidden = false; this.handlers = {}; this.attributes = {}; this.classList = { add() {} }; }
    append(...nodes) { this.children.push(...nodes); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    setAttribute(name, value) { this.attributes[name] = value; }
    set innerHTML(_value) { throw new Error("Unsafe HTML assignment"); }
  }
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new Node(tag), createTextNode: text => Object.assign(new Node("#text"), { textContent: text }) };
  const all = node => [node, ...node.children.flatMap(all)];
  try {
    const source = '````markdown\n# Preview\n\n<script>evil()</script>\n\n![tracking](https://evil.invalid/image)\n\n[bad](javascript:evil)\n\n```md\n# Nested\n```\n````';
    const root = renderMarkdown(source);
    const toggle = all(root).find(node => node.textContent === "Preview" && node.tag === "button");
    assert.ok(toggle);
    assert.equal(all(root).some(node => node.tag === "h1"), false);
    toggle.handlers.click();
    assert.equal(toggle.attributes["aria-pressed"], "true");
    assert.equal(root.children[0].children[1].hidden, true);
    assert.ok(all(root).some(node => node.tag === "h1" && node.children[0].textContent === "Preview"));
    assert.ok(!all(root).some(node => ["script", "img", "iframe"].includes(node.tag)));
    assert.ok(!all(root).some(node => node.href?.startsWith("javascript:")));
    assert.equal(all(root).filter(node => node.tag === "button" && ["Source", "Preview"].includes(node.textContent)).length, 1);
    const count = all(root).length;
    toggle.handlers.click();
    assert.equal(toggle.attributes["aria-pressed"], "false");
    assert.equal(root.children[0].children[1].hidden, false);
    assert.equal(root.children[0].children[2].hidden, true);
    toggle.handlers.click();
    assert.equal(all(root).length, count);
    assert.ok(!all(renderMarkdown('```html\n<h1>Not a preview</h1>\n```')).some(node => node.textContent === "Preview"));
  } finally { globalThis.document = previous; }
});

test("unclosed emphasis and CRLF snapshots render without dropping text", () => {
  assert.deepEqual(markdownBlocks("hello\r\nworld\r\n\r\n**still streaming"), [{ type: "p", text: "hello\nworld" }, { type: "p", text: "**still streaming" }]);
  assert.deepEqual(inlineTokens("**still streaming"), [{ type: "text", text: "**still streaming" }]);
});

test("fenced Mermaid preview is opt-in, reversible, and uses a data SVG image", async () => {
  class Node {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.textContent = "";
      this.hidden = false;
      this.disabled = false;
      this.handlers = {};
      this.attributes = {};
      this.classList = { add(name) { this.names = [...(this.names || []), name]; } };
      this.parent = null;
    }
    append(...nodes) {
      for (const node of nodes) { node.parent = this; this.children.push(node); }
    }
    replaceWith(node) {
      const parent = this.parent;
      const index = parent.children.indexOf(this);
      node.parent = parent;
      parent.children.splice(index, 1, node);
      this.parent = null;
    }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    setAttribute(name, value) { this.attributes[name] = value; }
    set innerHTML(_value) { throw new Error("Unsafe HTML assignment"); }
  }
  const previous = globalThis.document;
  globalThis.document = {
    createElement: tag => new Node(tag),
    createTextNode: text => Object.assign(new Node("#text"), { textContent: text }),
  };
  const all = node => [node, ...node.children.flatMap(all)];
  try {
    const source = "```mermaid\ngraph TD; A-->B\n```";
    const root = renderMarkdown(source, {
      renderMermaidPreview: async () => {
        const preview = new Node("div");
        preview.className = "mermaid-preview markdown-preview";
        const img = new Node("img");
        img.src = "data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E";
        img.alt = "Mermaid diagram";
        preview.append(img);
        return preview;
      },
    });
    const toggle = all(root).find(node => node.textContent === "Preview" && node.tag === "button");
    assert.ok(toggle);
    assert.equal(all(root).some(node => node.tag === "img"), false);
    await toggle.handlers.click();
    assert.equal(toggle.attributes["aria-pressed"], "true");
    assert.equal(root.children[0].children[1].hidden, true);
    const img = all(root).find(node => node.tag === "img");
    assert.ok(img);
    assert.match(img.src, /^data:image\/svg\+xml/);
    assert.ok(!all(root).some(node => ["script", "iframe"].includes(node.tag)));
    await toggle.handlers.click();
    assert.equal(toggle.attributes["aria-pressed"], "false");
    assert.equal(root.children[0].children[1].hidden, false);
    assert.equal(root.children[0].children[2].hidden, true);
    assert.ok(!all(renderMarkdown("```js\ngraph TD; A-->B\n```")).some(node => node.textContent === "Preview"));
  } finally { globalThis.document = previous; }
});
