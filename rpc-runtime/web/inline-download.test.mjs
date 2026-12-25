import test from "node:test";
import assert from "node:assert/strict";
import { inlineTokens, renderMarkdown } from "./markdown.mjs";

class Node {
  constructor(tag) {
    this.tag = tag; this.children = []; this.style = {}; this.attributes = {}; this.handlers = {};
    this.classList = { add() {} };
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, handler) { this.handlers[name] = handler; }
  set innerHTML(_value) { throw new Error("Unsafe HTML assignment"); }
}
const all = node => [node, ...node.children.flatMap(all)];
function fixture(run) {
  const previous = globalThis.document;
  globalThis.document = {
    createElement: tag => new Node(tag),
    createTextNode: text => Object.assign(new Node("#text"), { textContent: text }),
  };
  try { run(); } finally { globalThis.document = previous; }
}

test("commit links retain code labels with and without surrounding emphasis", () => fixture(() => {
  const href = "https://github.com/awcjack/nix-config/commit/626c0b5";
  for (const marker of ["", "**", "__", "*", "_"]) {
    const source = `${marker}[\`626c0b5\`](${href})${marker} — \`fix(darwin)\``;
    const paragraph = renderMarkdown(source).children[0];
    const first = paragraph.children[0];
    if (marker) assert.equal(first.tag, marker.length === 2 ? "strong" : "em");
    const link = marker ? first.children[0] : first;
    assert.equal(link.tag, "a");
    assert.equal(link.href, href);
    assert.equal(link.target, "_blank");
    assert.equal(link.rel, "noopener noreferrer");
    assert.deepEqual(link.children.map(node => [node.tag, node.textContent]), [["code", "626c0b5"]]);
    assert.equal(paragraph.children.at(-1).textContent, "fix(darwin)");
  }
}));

test("formatted file labels never create a second action inside a link or button", () => fixture(() => {
  const clicked = [];
  const source = '**[see _`README.md`_](https://host/a_b)** [**`README.md`**](docs/actual.md) *`other.md`*';
  const nodes = all(renderMarkdown(source, { onFilePreview: path => clicked.push(path) }));
  const links = nodes.filter(node => node.tag === "a");
  assert.deepEqual(links.map(link => link.href), ["https://host/a_b"]);
  assert.deepEqual(all(links[0]).map(node => node.tag), ["a", "#text", "em", "code"]);
  const buttons = nodes.filter(node => node.tag === "button");
  assert.deepEqual(buttons.map(node => node.attributes["aria-label"]), ["Preview README.md", "Preview other.md"]);
  assert.deepEqual(all(buttons[0]).map(node => node.tag), ["button", "strong", "code"]);
  buttons.forEach(node => node.handlers.click());
  assert.deepEqual(clicked, ["docs/actual.md", "other.md"]);
}));

test("nested formatting protects destinations, literal code, and rejected links", () => fixture(() => {
  const source = '_[**docs**](https://host/a_b(1))_ **``[`literal`](https://host)``** **[`bad.md`](javascript:alert(1))**';
  const nodes = all(renderMarkdown(source, { onFileDownload() {} }));
  assert.deepEqual(nodes.filter(node => node.tag === "a").map(node => node.href), ["https://host/a_b(1)"]);
  assert.ok(nodes.some(node => node.tag === "strong" && node.textContent === "docs"));
  assert.ok(nodes.some(node => node.tag === "code" && node.textContent === "[`literal`](https://host)"));
  assert.ok(nodes.some(node => node.textContent === "[`bad.md`](javascript:alert(1))"));
  assert.ok(!nodes.some(node => node.tag === "button"));
}));

test("table document labels download their own file in place, without a six-file cap", () => fixture(() => {
  const clicked = [];
  const source = "| Document | Contents |\n|---|---|\n" + Array.from({ length: 12 }, (_, i) =>
    `| [${i === 0 ? "Audit" : `Document ${i}`}](docs/report-${i}.md) | Findings |`).join("\n");
  const nodes = all(renderMarkdown(source, { onFileDownload: path => clicked.push(path) }));
  const buttons = nodes.filter(node => node.className === "file-download");
  assert.equal(buttons.length, 12);
  assert.deepEqual(clicked, [], "rendering must not fetch or download anything");
  assert.equal(buttons[0].textContent, "Audit");
  assert.equal(buttons[0].attributes["aria-label"], "Download Audit");
  assert.equal(buttons[0].title, "Download workspace file: docs/report-0.md (maximum 16 MiB)");
  assert.equal(buttons[0].href, undefined, "local file paths must not navigate the web app");
  buttons[0].handlers.click(); buttons[11].handlers.click();
  assert.deepEqual(clicked, ["docs/report-0.md", "docs/report-11.md"]);
}));

test("encoded spaces, angle paths, escaped spaces, parentheses and line anchors target the correct file", () => fixture(() => {
  const clicked = [];
  const source = '[CSV](reports/final%20draft.csv#L42) [PDF](<reports/annual report.pdf> "title") [zip](out/report(1).zip) [escaped](out/my\\ file.txt) [quote](out/a.zip \'title\')';
  const buttons = all(renderMarkdown(source, { onFileDownload: path => clicked.push(path) })).filter(node => node.className === "file-download");
  assert.deepEqual(buttons.map(node => node.textContent), ["CSV", "PDF", "zip", "escaped", "quote"]);
  buttons.forEach(node => node.handlers.click());
  assert.deepEqual(clicked, ["reports/final draft.csv", "reports/annual report.pdf", "out/report(1).zip", "out/my file.txt", "out/a.zip"]);
}));

test("sandbox image and file links preview only on click, never through browser URLs", () => fixture(() => {
  const clicked = [];
  const image = "![Updated Email Outbox](sandbox:/mnt/data/email-outbox.png)";
  const source = `${image} [**Report**](sandbox:/mnt/data/final%20draft.pdf#page=1) ![](sandbox:/mnt/data/chart.png) ![Screenshot](sandbox:/workspace/project/view.png)`;
  const nodes = all(renderMarkdown(source, { onFilePreview: path => clicked.push(path) }));
  assert.deepEqual(clicked, []);
  assert.ok(!nodes.some(node => node.tag === "a" || node.tag === "img" || node.textContent === "!"));
  const buttons = nodes.filter(node => node.className === "file-preview-button");
  assert.deepEqual(buttons.map(node => node.attributes["aria-label"]), ["Preview Updated Email Outbox", "Preview Report", "Preview chart.png", "Preview Screenshot"]);
  buttons.forEach(node => node.handlers.click());
  assert.deepEqual(clicked, ["/mnt/data/email-outbox.png", "/mnt/data/final draft.pdf", "/mnt/data/chart.png", "/workspace/project/view.png"]);
  assert.ok(all(renderMarkdown(image)).some(node => node.textContent === image), "without file actions, leave the Markdown literal");
  for (const target of ["sandbox://host/file", "sandbox:relative", "sandbox:/%2Fevil/file", "sandbox:/mnt/data/%00", "sandbox:/mnt/data/bad%ZZ"]) {
    const invalid = all(renderMarkdown(`![no](${target})`, { onFilePreview() {} }));
    assert.ok(!invalid.some(node => ["img", "a", "button"].includes(node.tag)), target);
  }
}));

test("ordinary URLs and anchors stay links, unsafe schemes stay text", () => fixture(() => {
  const clicked = [];
  const source = '[Web](https://host/docs/file.zip) [CDN](//host/file.zip) [Email](mailto:user@example.com) [Section](#part) [bad](javascript:alert(1)) [bad](file:///etc/passwd) [bad](data:text/html,evil)';
  for (const options of [
    { onFileDownload: path => clicked.push(path) },
    { onFilePreview: path => clicked.push(path) },
    { onFileDownload: path => clicked.push(path), onFilePreview: path => clicked.push(path) },
  ]) {
    const nodes = all(renderMarkdown(source, options));
    assert.deepEqual(nodes.filter(node => node.tag === "a").map(node => node.href), ["https://host/docs/file.zip", "//host/file.zip", "mailto:user@example.com", "#part"]);
    assert.equal(nodes.filter(node => node.tag === "button").length, 0);
    assert.deepEqual(clicked, []);
    for (const node of nodes.filter(node => node.tag === "a")) {
      assert.equal(node.rel, "noopener noreferrer");
      assert.equal(node.target, "_blank");
    }
  }
}));

test("inline-code file paths become inline download controls; fenced source stays untouched", () => fixture(() => {
  const clicked = [];
  const source = 'Saved `/workspace/out/final draft.pdf` and `README.md`; use `npm install`.\n\n```sh\ncat /workspace/example.txt\n```';
  const nodes = all(renderMarkdown(source, { onFileDownload: path => clicked.push(path) }));
  const buttons = nodes.filter(node => node.className === "file-download");
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].children[0].tag, "code");
  buttons.forEach(node => node.handlers.click());
  assert.deepEqual(clicked, ["/workspace/out/final draft.pdf", "README.md"]);
  assert.ok(nodes.some(node => node.tag === "code" && node.textContent === "npm install"));
  assert.ok(nodes.some(node => node.tag === "code" && node.textContent === "cat /workspace/example.txt"));
}));

test("download rendering is opt-in and Markdown previews inherit the callback", () => fixture(() => {
  const ordinary = all(renderMarkdown('[Audit](docs/audit.md) `README.md`'));
  assert.equal(ordinary.filter(node => node.className === "file-download").length, 0);
  assert.equal(ordinary.find(node => node.tag === "a").href, "docs/audit.md");
  const clicked = [];
  const root = renderMarkdown('```md\n[Audit](docs/audit.md)\n```', { onFileDownload: path => clicked.push(path) });
  all(root).find(node => node.textContent === "Preview").handlers.click();
  all(root).find(node => node.className === "file-download").handlers.click();
  assert.deepEqual(clicked, ["docs/audit.md"]);
}));

for (const withDownload of [false, true]) {
  test(`file labels and code paths preview as the sole primary action (${withDownload ? "both callbacks" : "preview only"}), including fenced Markdown`, () => fixture(() => {
    const downloads = [], previews = [];
    const options = { onFilePreview: path => previews.push(path) };
    if (withDownload) options.onFileDownload = path => downloads.push(path);
    const root = renderMarkdown('[Report](out/report.md) `README.md`\n\n```md\n[Image](out/a.png) `out/data.csv`\n```', options);
    assert.deepEqual(previews, [], "rendering must not preview anything");
    const buttons = all(root).filter(node => node.className === "file-preview-button");
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].textContent, "Report");
    assert.equal(buttons[0].attributes["aria-label"], "Preview Report");
    assert.equal(buttons[0].title, "Preview workspace file: out/report.md (maximum 16 MiB)");
    assert.equal(buttons[0].href, undefined);
    assert.equal(buttons[1].children[0].tag, "code");
    assert.equal(buttons[1].children[0].textContent, "README.md");
    assert.equal(buttons[1].attributes["aria-label"], "Preview README.md");
    buttons.forEach(node => node.handlers.click());
    assert.deepEqual(previews, ["out/report.md", "README.md"]);
    all(root).find(node => node.textContent === "Preview" && node.className === "text-button").handlers.click();
    const nestedButtons = all(root).filter(node => node.className === "file-preview-button").slice(2);
    assert.equal(nestedButtons.length, 2);
    assert.equal(nestedButtons[0].textContent, "Image");
    assert.equal(nestedButtons[0].attributes["aria-label"], "Preview Image");
    nestedButtons.forEach(node => node.handlers.click());
    assert.deepEqual(previews, ["out/report.md", "README.md", "out/a.png", "out/data.csv"]);
    assert.deepEqual(downloads, [], "preview actions must never invoke downloads");
    assert.equal(all(root).filter(node => node.className === "file-download").length, 0);
    assert.equal(all(root).filter(node => node.tag === "button").length, 6, "only four file actions, Copy and the fence toggle; no adjacent controls");
  }));
}

test("balanced destinations preserve external URLs and incomplete links remain visible", () => {
  assert.deepEqual(inlineTokens('[Web](https://host/report(1).zip)'), [{ type: "a", text: "Web", href: "https://host/report(1).zip" }]);
  for (const text of ["[still streaming](docs/report", "**[`README.md`](https://host"]) {
    assert.deepEqual(inlineTokens(text), [{ type: "text", text }]);
  }
  assert.deepEqual(inlineTokens('[bad](javascript:alert(1))'), [{ type: "text", text: "[bad](javascript:alert(1))" }]);
});
