// The editor's pieces that run without a browser: input rules, commands, paste cleanup through the schema's parse
// rules (on linkedom's DOM), the read-only renderer, Plane's HTML and the server-side check.
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { DOMParser, Node, Slice } from "prosemirror-model";
import { undo } from "prosemirror-history";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { safeHref, readFileLink, fileLink, docText, type DocNode } from "../src/doc.ts";
import { fromHtml } from "../src/html.ts";
import { issueKeys, issueRefs } from "../src/issue-ref.ts";
import { fromMarkdown, toMarkdown } from "../src/markdown.ts";
import { renderDoc } from "../src/render.ts";
import { schema } from "../src/schema.ts";
import { DocError, validateDoc } from "../src/validate.ts";
import { commandFor, setLink } from "../src/view/commands.ts";
import { upload, uploadPlugin } from "../src/view/upload.ts";
import { PAGE_DRAG } from "../src/drag.ts";
import { issueRefKeys } from "../src/view/issue-ref.ts";
import { applyBlock, caretQuery, dismissQuery, insertIssueKey, insertMention } from "../src/view/caret-query.ts";
import { markdownSlice, plugins } from "../src/view/plugins.ts";
import { matchBlocks, SLASH_BLOCKS } from "../src/react/blocks.ts";
import { highlighted, menuAction, menuKey, sessionFor, type Chosen, type Session } from "../src/react/menu-state.ts";

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}.html`, import.meta.url), "utf8");
const plain = (n: Node) => JSON.parse(JSON.stringify(n.toJSON())) as DocNode;

/** Just enough of an EditorView for input rules and commands. */
function fakeView(md = "", opts: Parameters<typeof plugins>[0] = {}) {
  const v = {
    state: EditorState.create({ doc: Node.fromJSON(schema, fromMarkdown(md)), plugins: plugins(opts) }),
    composing: false,
    dispatch(tr: Transaction) {
      v.state = v.state.apply(tr);
    },
  };
  return v;
}

/** Types text as the browser would: every character offered to the input rules first. */
function type(v: ReturnType<typeof fakeView>, text: string) {
  const rules = v.state.plugins.find((p) => p.props.handleTextInput)!;
  for (const ch of text) {
    const { from, to } = v.state.selection;
    const handled = rules.props.handleTextInput!.call(rules, v as never, from, to, ch, () =>
      v.state.tr.insertText(ch, from, to),
    );
    if (!handled) v.dispatch(v.state.tr.insertText(ch, from, to));
  }
}

const md = (v: ReturnType<typeof fakeView>) => toMarkdown(plain(v.state.doc));

test("Markdown shortcuts while typing", () => {
  const cases: [string, string][] = [
    ["# Title", "# Title\n"],
    ["### Small", "### Small\n"],
    ["- item", "- item\n"],
    ["1. first", "1. first\n"],
    ["[ ] todo", "- [ ] todo\n"],
    ["[x] done", "- [x] done\n"],
    ["> quote", "> quote\n"],
    ["**bold** and *it* and _it_ and ~~gone~~ and `code` ", "**bold** and *it* and *it* and ~~gone~~ and `code`\n"],
    ["see https://x.dev/a ok", "see <https://x.dev/a> ok\n"],
    ["2 * 3 * 4", "2 \\* 3 \\* 4\n"],
    ["snake_case_name", "snake_case_name\n"],
  ];
  for (const [typed, want] of cases) {
    const v = fakeView();
    type(v, typed);
    expect(md(v), typed).toBe(want);
  }
  const v = fakeView();
  type(v, "```ts ");
  type(v, "let a");
  expect(md(v)).toBe("```ts\nlet a\n```\n");
  const hr = fakeView();
  type(hr, "---");
  expect(hr.state.doc.content.content.map((n) => n.type.name)).toStrictEqual(["horizontal_rule", "paragraph"]);
});

/** Mod is ⌘ on a Mac and Ctrl elsewhere, as prosemirror-keymap reads it (CI runs on Linux). */
const mac = /Mac|iP(hone|[oa]d)/.test(globalThis.navigator?.platform ?? "");

/** Presses a key as the browser would: each plugin's handleKeyDown in order, until one takes it. */
function press(v: ReturnType<typeof fakeView>, key: string, mods: { shift?: boolean; mod?: boolean } = {}) {
  const e = {
    key,
    keyCode: key === "Enter" ? 13 : 0,
    shiftKey: !!mods.shift,
    metaKey: !!mods.mod && mac,
    ctrlKey: !!mods.mod && !mac,
    altKey: false,
  };
  return v.state.plugins.some((p) => p.props.handleKeyDown?.call(p, v as never, e as never));
}

test("comments: Enter sends, Shift+Enter makes a new line or list item; descriptions keep Enter", () => {
  let sent = 0;
  const comment = fakeView("hello", { submit: () => sent++, enterSends: true });
  comment.dispatch(comment.state.tr.setSelection(TextSelection.atEnd(comment.state.doc)));
  expect(press(comment, "Enter")).toBeTruthy();
  expect(sent).toBe(1);
  expect(press(comment, "Enter", { shift: true })).toBeTruthy();
  expect(sent).toBe(1);
  expect(comment.state.doc.childCount).toBe(2);
  expect(press(comment, "Enter", { mod: true })).toBeTruthy();
  expect(sent).toBe(2);

  const list = fakeView("- one", { submit: () => sent++, enterSends: true });
  list.dispatch(list.state.tr.setSelection(TextSelection.atEnd(list.state.doc)));
  press(list, "Enter", { shift: true });
  expect(list.state.doc.firstChild!.childCount).toBe(2);

  const description = fakeView("hello", { submit: () => sent++ });
  description.dispatch(description.state.tr.setSelection(TextSelection.atEnd(description.state.doc)));
  press(description, "Enter");
  expect(sent).toBe(2);
  expect(description.state.doc.childCount).toBe(2);
});

test("toolbar commands: lists switch in place, a collapsible wraps the selected blocks, links only when safe", () => {
  const v = fakeView("one\n\ntwo\n\nthree");
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 1, v.state.doc.content.size - 1)));
  commandFor("bullet_list")(v.state, v.dispatch);
  expect(md(v)).toBe("- one\n- two\n- three\n");
  commandFor("task_list")(v.state, v.dispatch);
  expect(md(v)).toBe("- [ ] one\n- [ ] two\n- [ ] three\n");
  commandFor("ordered_list")(v.state, v.dispatch);
  expect(md(v)).toBe("1. one\n2. two\n3. three\n");

  const c = fakeView("a\n\nb");
  c.dispatch(c.state.tr.setSelection(TextSelection.create(c.state.doc, 1, 5)));
  commandFor("code_block")(c.state, c.dispatch);
  expect(md(c)).toBe("```\na\nb\n```\n");

  const l = fakeView("see docs here");
  l.dispatch(l.state.tr.setSelection(TextSelection.create(l.state.doc, 5, 9)));
  expect(setLink("javascript:alert(1)")(l.state, l.dispatch)).toBe(false);
  expect(setLink("x.dev/docs")(l.state, l.dispatch)).toBe(true);
  expect(md(l)).toBe("see [docs](https://x.dev/docs) here\n");
  l.dispatch(l.state.tr.setSelection(TextSelection.create(l.state.doc, 7)));
  setLink("")(l.state, l.dispatch);
  expect(md(l), "at a caret, the whole link goes").toBe("see docs here\n");
});

test("paste: messy Google Docs and Word HTML is fitted to the schema, scripts and styles go", () => {
  const { document } = parseHTML(`<!doctype html><html><body>${fixture("paste-messy")}</body></html>`);
  (globalThis as { window?: unknown }).window = { getComputedStyle: () => ({}) };
  const doc = DOMParser.fromSchema(schema).parse(document.body as unknown as HTMLElement);
  doc.check();
  const out = toMarkdown(plain(doc));
  expect(out).toMatch(/^# Quarterly plan$/m);
  expect(out).toMatch(
    /\*\*Bold lead\.\*\* Normal text with \*italic words\* and a \[link\]\(https:\/\/example\.com\/doc\)\./,
  );
  expect(out).toMatch(/^- First point\n- ~~Struck point~~$/m);
  expect(out).toMatch(/Word junk/);
  expect(out).toMatch(/cell A/);
  expect(out).toMatch(/<u>Underlined<\/u> end/);
  expect(out).not.toMatch(/pwned|script|style=|MsoNormal|<img/);
});

test("a URL becomes a link on Enter as on a space, and before a comment is sent (RSVA-627)", () => {
  const url = "https://www.figma.com/design/anPlpiWo5Kln1kxAqHlQIG/laserchat?node-id=58-2819&t=aO8V56plOO25wwvl-4";
  const description = fakeView();
  type(description, url);
  expect(press(description, "Enter")).toBeTruthy();
  type(description, "next");
  expect(md(description)).toBe(`<${url}>\n\nnext\n`);

  const sentence = fakeView();
  type(sentence, "see https://x.dev/a.");
  press(sentence, "Enter");
  expect(md(sentence), "a URL ending in a full stop is not one the caret ends").toBe("see https\\://x.dev/a.\n");

  let sent = "";
  const comment = fakeView("", { submit: () => (sent = md(comment)), enterSends: true });
  type(comment, url);
  expect(press(comment, "Enter")).toBeTruthy();
  expect(sent).toBe(`<${url}>\n`);

  const code = fakeView("```\n\n```");
  code.dispatch(code.state.tr.setSelection(TextSelection.atStart(code.state.doc)));
  type(code, "https://x.dev");
  press(code, "Enter");
  expect(code.state.doc.rangeHasMark(0, code.state.doc.content.size, schema.marks.link!), "code holds no link").toBe(
    false,
  );
});

test("paste: bare URLs in plain text arrive as links, by the rule Markdown links them (RSVA-627)", () => {
  const parse = (text: string, md = "") => {
    const at = fakeView(md);
    const p = at.state.plugins.find((x) => x.props.clipboardTextParser)!;
    return p.props.clipboardTextParser!.call(p, text, at.state.doc.resolve(1), true, at as never);
  };
  const links = (s: Slice) => {
    const out: string[] = [];
    s.content.descendants((n) => {
      if (n.isText && n.marks.some((m) => m.type === schema.marks.link)) out.push(n.text!);
    });
    return out;
  };
  const url = "https://www.figma.com/design/anPlpiWo5Kln1kxAqHlQIG/laserchat?node-id=58-2819&t=aO8V56plOO25wwvl-4";
  expect(links(parse(url))).toStrictEqual([url]);
  expect(links(parse(`look (https://x.dev/a), then https://y.dev.\nno: xhttps://z.dev`))).toStrictEqual([
    "https://x.dev/a",
    "https://y.dev",
  ]);
  expect(links(parse("javascript:alert(1) and ftp://x.dev"))).toStrictEqual([]);
  expect(links(parse(url, "```\n\n```")), "in code it stays text").toStrictEqual([]);
});

test("paste: plain text that looks like Markdown arrives formatted; other text stays text", () => {
  const s = markdownSlice("## Notes\n\n- [x] shipped\n- **bold** item")!;
  expect(s.content.content.map((n) => n.type.name)).toStrictEqual(["heading", "task_list", "bullet_list"]);
  expect(markdownSlice("just a sentence, nothing else")).toBe(null);
});

test("a collapsible section (gone since PLNR-378) opens out: a stored one in the editor, the reader and Markdown", () => {
  const stored = {
    type: "doc",
    content: [
      {
        type: "details",
        attrs: { open: false },
        content: [
          {
            type: "details_summary",
            content: [
              { type: "text", text: "S" },
              { type: "text", text: "c", marks: [{ type: "code" }] },
            ],
          },
          { type: "paragraph", content: [{ type: "text", text: "body" }] },
        ],
      },
    ],
  } as unknown as DocNode;
  const want = "**S**`c`\n\nbody\n";
  expect(toMarkdown(stored)).toBe(want);
  expect(toMarkdown(validateDoc(stored)), "the server stores it opened out").toBe(want);
  expect(toMarkdown(fromMarkdown("<details open>\n<summary>S</summary>\n\nbody\n</details>"))).toBe("**S**\n\nbody\n");
  expect(toMarkdown(fromHtml("<details><summary>S</summary><p>body</p></details>"))).toBe("**S**\n\nbody\n");
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const host = document.createElement("div");
  host.append(renderDoc(stored, {}, document as unknown as Document) as never);
  expect(host.innerHTML).toBe("<p><strong>S</strong><code>c</code></p><p>body</p>");
  expect(SLASH_BLOCKS.some((b) => (b.cmd as string) === "details")).toBe(false);
});

test("the reader renders what the editor shows, without parsing HTML and without unsafe links", () => {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const doc = fromMarkdown("# T\n\n- [x] done\n\n[ok](https://x.dev) <b onclick=x>t</b>");
  const bad = structuredClone(doc);
  bad.content!.at(-1)!.content![0]!.marks = [{ type: "link", attrs: { href: "javascript:alert(1)" } }];
  const host = document.createElement("div");
  host.append(renderDoc(bad, {}, document as unknown as Document) as never);
  expect(host.querySelector("h1")?.textContent).toBe("T");
  expect(host.querySelector('ul[data-type="taskList"] input')?.getAttribute("type")).toBe("checkbox");
  expect(host.querySelectorAll("a").length, "the unsafe link is text").toBe(0);
  expect(host.querySelector("b"), "tags in the source stay text").toBe(null);
  expect(host.textContent.includes("<b onclick=x>t</b>")).toBeTruthy();
});

test("a comment's reading: a file is a card, a long log folds, a quote names its author", () => {
  const { document } = parseHTML("<html><body></body></html>");
  const sha = "a".repeat(64);
  const href = fileLink(`/files/atlas/${sha}`, "du (oct30).txt", 2100);
  expect(readFileLink(href)).toStrictEqual({ name: "du (oct30).txt", size: 2100 });
  expect(safeHref(href)).toBe(href);
  expect(safeHref(`/files/atlas/${sha}`), "a bare path is not a link: it says nothing to show").toBe(null);
  expect(safeHref(`/files/atlas/${sha}?name=x&size=1&then=y`)).toBe(null);
  expect(safeHref("/etc/passwd")).toBe(null);
  const long = fileLink(`/files/atlas/${sha}`, "отчёт ".repeat(40), 1);
  expect(safeHref(long), "a long name in Cyrillic is still a file").toBe(long);
  const md = `> **Mira**\n>\n> Keep the key?\n\n> no author here\n\n[du (oct30).txt](${href})\n\ntext [du](${href}) inline\n\n\`\`\`\n${Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n")}\n\`\`\`\n\n\`\`\`\nshort\n\`\`\``;
  const doc = fromMarkdown(md);
  expect(toMarkdown(doc).includes(href), "the link survives Markdown").toBe(true);
  const host = document.createElement("div");
  host.append(renderDoc(doc, { foldCode: true, fileSize: (n) => `${n} B` }, document as unknown as Document) as never);
  const card = host.querySelector(".file-card");
  expect(decodeURIComponent(card?.getAttribute("href") ?? ""), "linkedom's href setter decodes").toBe(
    decodeURIComponent(href),
  );
  expect(card?.textContent).toBe("du (oct30).txt2100 B");
  expect(host.querySelectorAll(".file-card").length, "a link inside a sentence stays a link").toBe(1);
  expect(host.querySelector("blockquote .quote-author")?.textContent).toBe("Mira");
  expect(host.querySelectorAll(".quote-author").length, "a quote of one paragraph has no author").toBe(1);
  const fold = host.querySelector(".code-fold");
  expect(host.querySelectorAll(".code-fold").length, "a short block stays whole").toBe(1);
  expect(fold?.hasAttribute("data-cut")).toBe(true);
  expect(fold?.querySelector("button")?.textContent).toBe("Show 3 more lines");
  fold?.querySelector("button")?.click();
  expect(fold?.hasAttribute("data-cut")).toBe(false);
  expect(fold?.querySelector("button")?.textContent).toBe("Show less");
  const plainHost = document.createElement("div");
  plainHost.append(renderDoc(doc, {}, document as unknown as Document) as never);
  expect(plainHost.querySelectorAll(".file-card, .code-fold").length, "a description draws neither").toBe(0);
});

test("Plane HTML: rule div, task items, mentions, images, tables, dropped tags", () => {
  const doc = fromHtml(
    '<p>Hi <mention-component label="Robin"></mention-component>!</p><div data-type="horizontalRule"><div></div></div>' +
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div><p>done</p></div></li></ul>' +
      '<p><img src="https://x.dev/i.png" alt="shot"><script>alert(1)</script><style>p{}</style></p>' +
      "<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>" +
      '<p><a href="javascript:alert(1)">bad</a> <a href="https://ok.dev">ok</a></p>',
  );
  expect(toMarkdown(doc)).toBe(
    "Hi @Robin!\n\n---\n\n- [x] done\n\n[shot](https://x.dev/i.png)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nbad [ok](https://ok.dev/)\n",
  );
});

const ANN = "01a184e8-6f14-7a63-9060-5c74bf8f8f89";

const MENUS = { triggers: ["@", "#", "/"] as const, keys: () => false };

/** None of `texts`, typed into an empty editor with the menus, leaves a query open. */
function noQuery(texts: string[]) {
  for (const typed of texts) {
    const w = fakeView("", { menus: MENUS });
    type(w, typed);
    expect(caretQuery(w.state), typed).toBe(null);
  }
}

test("@ menu: the query before the caret, picking a person, Esc, and no query in code or mid-word", () => {
  const v = fakeView("", { menus: MENUS });
  type(v, "ping @an");
  expect(caretQuery(v.state)).toStrictEqual({ trigger: "@", from: 6, to: 9, query: "an" });
  expect(insertMention(v as never, ANN, "Ann Lee")).toBeTruthy();
  type(v, "ok");
  expect(md(v)).toBe(`ping [@Ann Lee](mention:${ANN}) ok\n`);
  expect(caretQuery(v.state)).toBe(null);

  type(v, " @b");
  expect(dismissQuery(v as never)).toBeTruthy();
  expect(caretQuery(v.state), "Esc closes it").toBe(null);
  type(v, "o");
  expect(caretQuery(v.state), "and typing on in the same query keeps it closed").toBe(null);
  type(v, " @");
  expect(caretQuery(v.state)?.query, "a new @ opens it again").toStrictEqual("");

  noQuery(["mail a@b", "`@x"]);
  const w = fakeView("", {});
  type(w, "@ann");
  expect(caretQuery(w.state), "without the option there is no query").toBe(null);
});

test("# menu: a key or words of a title after #, the bare key picked, and # at a line's start still a heading", () => {
  const v = fakeView("", { menus: MENUS });
  type(v, "see #login bug");
  expect(caretQuery(v.state)).toStrictEqual({ trigger: "#", from: 5, to: 15, query: "login bug" });
  expect(insertMention(v as never, ANN, "Ann"), "a person does not go in place of #").toBe(false);
  expect(insertIssueKey(v as never, "PLNR-43")).toBeTruthy();
  type(v, "first");
  expect(md(v), "plain text, no # and no link").toBe("see PLNR-43 first\n");
  expect(caretQuery(v.state)).toBe(null);

  type(v, " #pl");
  expect(dismissQuery(v as never)).toBeTruthy();
  type(v, "nr");
  expect(caretQuery(v.state), "Esc closes it as it does the @ menu").toBe(null);

  // "# " makes a heading as before; the menu's query was "" for the moment between the two keys.
  const h = fakeView("", { menus: MENUS });
  type(h, "#");
  expect(caretQuery(h.state)).toStrictEqual({ trigger: "#", from: 1, to: 2, query: "" });
  type(h, " Title");
  expect(md(h)).toBe("# Title\n");
  expect(caretQuery(h.state)).toBe(null);
  type(h, " ##");
  expect(caretQuery(h.state), "## is not a query").toBe(null);

  noQuery(["issue#12", "C#", "(x)#y", "a # b", "`#x"]);
  const w = fakeView("", { menus: { triggers: ["@"], keys: () => false } });
  type(w, "#x");
  expect(caretQuery(w.state), "only the triggers asked for").toBe(null);
});

test("/ menu: a block's name after /, the block applied and the / gone, no query in a URL or a path", () => {
  const v = fakeView("", { menus: MENUS });
  type(v, "/bul");
  expect(caretQuery(v.state)).toStrictEqual({ trigger: "/", from: 1, to: 5, query: "bul" });
  expect(insertIssueKey(v as never, "PLNR-1"), "a key does not go in place of /").toBe(false);
  expect(applyBlock(v as never, commandFor("bullet_list"))).toBeTruthy();
  type(v, "item");
  expect(md(v)).toBe("- item\n");

  const h = fakeView("Title", { menus: MENUS });
  h.dispatch(h.state.tr.setSelection(TextSelection.atEnd(h.state.doc)));
  type(h, " /h2");
  expect(applyBlock(h as never, commandFor("h2"))).toBeTruthy();
  expect(md(h)).toBe("## Title\n");

  // The nearest trigger wins: "/" typed after a "#" query is the block menu's.
  const n = fakeView("", { menus: MENUS });
  type(n, "#fix /co");
  expect(caretQuery(n.state)?.trigger).toBe("/");

  noQuery(["https://x.dev/a", "and/or", "a/", "`/x"]);
});

test("/ menu rows: the toolbar's blocks without inline code, matched by a word, the command or the name without spaces", () => {
  expect(SLASH_BLOCKS.map((b) => b.label)).toStrictEqual([
    "Text",
    "Heading 1",
    "Heading 2",
    "Heading 3",
    "Bulleted list",
    "Numbered list",
    "Checklist",
    "Quote",
    "Code block",
    "Table",
  ]);
  const names = (q: string) => matchBlocks(q).map((b) => b.label);
  expect(names("h2")).toStrictEqual(["Heading 2"]);
  expect(names("bul")).toStrictEqual(["Bulleted list"]);
  expect(names("codeblock")).toStrictEqual(["Code block"]);
  expect(names("head")).toStrictEqual(["Heading 1", "Heading 2", "Heading 3"]);
  expect(names("").length).toBe(10);
  expect(names("tab")).toStrictEqual(["Table"]);
  // In a table cell, "/" offers what can be done to the table.
  expect(matchBlocks("", true).map((b) => b.label)).toStrictEqual([
    "Row above",
    "Row below",
    "Column left",
    "Column right",
    "Delete row",
    "Delete column",
    "Delete table",
  ]);
  expect(matchBlocks("del", true).map((b) => b.label)).toStrictEqual(["Delete row", "Delete column", "Delete table"]);
  expect(names("zzz")).toStrictEqual([]);
});

test("caret menus: a search opened once per trigger, and Enter in a query with a space only for a chosen row", () => {
  let opened = 0;
  const open = () => ++opened;
  let s: Session<number> | null = null;
  for (const at of ["#5", "#5", "#5"]) s = sessionFor(s, at, open);
  expect(opened, "typing on in one # query keeps its index").toBe(1);
  s = sessionFor(s, null, open);
  expect(s, "dropped when the query ends").toBe(null);
  s = sessionFor(s, "#5", open);
  expect(opened, "a # typed again opens a new one").toBe(2);

  // "#42 for the details" + Enter: nothing highlighted, the key goes to the editor, which makes a new line.
  const v = fakeView("", {
    menus: {
      triggers: ["#"],
      keys: (e) =>
        menuAction(e.key, highlighted({ query: "", index: 0 }, "q", caretQuery(v.state)!.query, 3), 3) !== null,
    },
  });
  type(v, "see #42 for the details");
  expect(highlighted({ query: "", index: 0 }, "q", "42 for the details", 3)).toBe(-1);
  expect(menuAction("Enter", -1, 3)).toBe(null);
  expect(menuAction("Tab", -1, 3)).toBe(null);
  expect(press(v, "Enter")).toBeTruthy();
  expect(v.state.doc.childCount, "a new line").toBe(2);
  expect(v.state.doc.firstChild!.textContent, "the text untouched").toBe("see #42 for the details");
  expect(caretQuery(v.state)).toBe(null);

  // Without a space the first row is highlighted and Enter picks it; with one, only a row the arrows or the mouse chose.
  expect(highlighted({ query: "", index: 0 }, "q", "core", 3)).toBe(0);
  expect(menuAction("Enter", 0, 3)).toStrictEqual({ pick: 0 });
  expect(menuAction("ArrowDown", -1, 3)).toStrictEqual({ move: 0 });
  expect(menuAction("ArrowUp", -1, 3)).toStrictEqual({ move: 2 });
  expect(menuAction("ArrowUp", 0, 3)).toStrictEqual({ move: 2 });
  const chosen: Chosen = { query: "q", index: 1 };
  expect(highlighted(chosen, "q", "42 for the details", 3)).toBe(1);
  expect(menuAction("Enter", 1, 3)).toStrictEqual({ pick: 1 });
  expect(menuAction("Escape", -1, 3)).toBe("dismiss");
});

/**
 * The comment field's editor (rich-editors.tsx, Composer): Enter sends, and the three menus take keys as CaretMenus does
 * (menuKey), over fixed rows: "/" the toolbar's blocks, "#" one issue, no row chosen by the arrows.
 */
function commentView() {
  let sent = 0;
  let sentText = "";
  const keys = (e: KeyboardEvent) => {
    const q = caretQuery(v.state)!;
    const rows =
      q.trigger === "/"
        ? matchBlocks(q.query).map((b) => () => applyBlock(v as never, commandFor(b.cmd)))
        : q.trigger === "#" && q.query
          ? [() => insertIssueKey(v as never, "CORE-7")]
          : [];
    return menuKey(e, highlighted({ query: "", index: 0 }, "q", q.query, rows.length), rows.length, {
      dismiss: () => dismissQuery(v as never),
      move: () => {},
      pick: (i) => rows[i]!(),
    });
  };
  const submit = () => {
    sent++;
    sentText = md(v);
  };
  const v: ReturnType<typeof fakeView> = fakeView("", {
    submit,
    enterSends: true,
    menus: { triggers: ["@", "#", "/"], keys },
  });
  return { v, sent: () => sent, sentText: () => sentText };
}

test('comment field: "/" and "#" pick on Enter without sending, Esc closes the menu and keeps the text, Enter sends after', () => {
  const c = commentView();
  type(c.v, "/bul");
  expect(press(c.v, "Enter")).toBeTruthy();
  type(c.v, "item");
  expect(md(c.v), "Enter picked the block").toBe("- item\n");
  expect(c.sent(), "and sent nothing").toBe(0);

  // ⌘/Ctrl+Enter with the menu open is the field's: it sends, the "/bul" untouched.
  const m = commentView();
  type(m.v, "/bul");
  expect(caretQuery(m.v.state)).toBeTruthy();
  expect(press(m.v, "Enter", { mod: true })).toBeTruthy();
  expect(m.sent()).toBe(1);
  expect(m.sentText()).toBe("/bul\n");

  const k = commentView();
  type(k.v, "see #core");
  expect(press(k.v, "Enter")).toBeTruthy();
  type(k.v, "ok /h");
  expect(c.sent() + k.sent()).toBe(0);
  expect(press(k.v, "Escape")).toBeTruthy();
  expect(caretQuery(k.v.state), "Esc closes the menu").toBe(null);
  expect(md(k.v), "and leaves the text").toBe("see CORE-7 ok /h\n");
  expect(k.sent()).toBe(0);
  expect(press(k.v, "Enter")).toBeTruthy();
  expect(k.sent(), "with no menu Enter sends").toBe(1);

  // "#core login": a query with a space highlights no row, so Enter is the field's, as in a description: here it sends.
  const s = commentView();
  type(s.v, "see #core login");
  expect(caretQuery(s.v.state)).toBeTruthy();
  press(s.v, "Enter");
  expect(s.sent()).toBe(1);
  expect(s.sentText(), "the text as typed").toBe("see #core login\n");
});

test('comment field: every block "/" offers survives the comment\'s Markdown', () => {
  for (const b of SLASH_BLOCKS) {
    const { v } = commentView();
    type(v, "/");
    expect(applyBlock(v as never, commandFor(b.cmd)), b.label).toBeTruthy();
    type(v, "x");
    if (b.cmd !== "paragraph") expect(v.state.doc.firstChild!.type.name, b.label).not.toBe("paragraph");
    expect(Node.fromJSON(schema, fromMarkdown(md(v))).eq(v.state.doc), b.label).toBeTruthy();
  }
});

test("# menu: a key picked inside a link's text goes in without the link", () => {
  const v = fakeView("[see more](https://x.dev/)", { menus: MENUS });
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 4)));
  type(v, " #co");
  expect(insertIssueKey(v as never, "CORE-1")).toBeTruthy();
  let linked: boolean | undefined;
  v.state.doc.descendants((n) => {
    if (n.isText && n.text!.includes("CORE-1")) linked = n.marks.some((m) => m.type === schema.marks.link);
  });
  expect(linked).toBe(false);
});

test("mentions: pasted from a page, rendered with the current name, checked by the server", () => {
  const { document } = parseHTML(
    `<!doctype html><html><body><p>Hi <span class="mention" data-mention="${ANN}">@Ann</span> <span data-mention="x">@Bad</span></p></body></html>`,
  );
  const doc = plain(DOMParser.fromSchema(schema).parse(document.body as unknown as HTMLElement));
  expect(doc.content![0]!.content).toStrictEqual([
    { type: "text", text: "Hi " },
    { type: "mention", attrs: { id: ANN, label: "Ann" } },
    { type: "text", text: " @Bad" },
  ]);
  const host = document.createElement("div");
  host.append(
    renderDoc(
      doc,
      { mentionName: (id) => (id === ANN ? "Ann Lee" : undefined) },
      document as unknown as Document,
    ) as never,
  );
  expect(host.querySelector(".mention")?.textContent).toBe("@Ann Lee");
  expect(host.querySelector(".mention")?.getAttribute("data-mention")).toBe(ANN);
  expect(validateDoc(doc)).toStrictEqual(doc);
  expect(() =>
    validateDoc({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: "nope", label: "x" } }] }],
    }),
  ).toThrow(DocError);
  expect(() =>
    validateDoc({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: ANN, label: "x".repeat(81) } }] }],
    }),
  ).toThrow(DocError);
});

test("the server's check: schema, safe links, size and depth caps, canonical form", () => {
  const ok = fromMarkdown("# Hi\n\n- a\n  - b");
  expect(validateDoc(ok)).toStrictEqual(ok);
  expect(() => validateDoc({ type: "doc", content: [{ type: "script", text: "x" }] })).toThrow(DocError);
  expect(() =>
    validateDoc({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:x" } }] }],
        },
      ],
    }),
  ).toThrow(DocError);
  expect(() =>
    validateDoc({ type: "doc", content: [{ type: "bullet_list", content: [{ type: "paragraph" }] }] }),
  ).toThrow(DocError);
  expect(() => validateDoc({ type: "doc", content: [{ type: "heading", attrs: { level: 9 } }] })).toThrow(DocError);
  let deep: DocNode = { type: "paragraph", content: [{ type: "text", text: "x" }] };
  for (let i = 0; i < 100; i++) deep = { type: "blockquote", content: [deep] };
  expect(() => validateDoc({ type: "doc", content: [deep] })).toThrow(/deeper/);
  expect(() =>
    validateDoc({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(500_000) }] }],
    }),
  ).toThrow(/longer/);
  expect(
    docText(
      validateDoc({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "a" },
              { type: "text", text: "b" },
            ],
          },
        ],
      }),
    ),
  ).toBe("ab");
});

test("issue keys in text: the one rule, standing on their own, upper case, numbers an issue can have", () => {
  const keys = (s: string) =>
    issueKeys(s).map((k) => (s.slice(k.from, k.to) === k.key ? k.key : `${k.key} at ${k.from}`));
  expect(keys("PLNR-1. (INFRA-2), LAS-3: OPTO-4! ABCDEFGHIJKL-5 and LAS-2147483647")).toStrictEqual([
    "PLNR-1",
    "INFRA-2",
    "LAS-3",
    "OPTO-4",
    "ABCDEFGHIJKL-5",
    "LAS-2147483647",
  ]);
  for (const s of [
    "a/PLNR-1",
    "x.PLNR-1",
    "PLNR-1-2",
    "_PLNR-1",
    "PLNR-1_",
    "ПPLNR-1",
    "plnr-1",
    "Plnr-1",
    "PLNR-0",
    "PLNR-01",
    "PLNR-12345678901",
    "ABCDEFGHIJKLM-1",
  ])
    expect(keys(s), s).toStrictEqual([]);
});

test("issue keys: found on their own, linked in the reader and drawn in the editor, never in code or links", () => {
  const known = new Set(["PLNR-27", "INFRA-3"]);
  const href = (k: string) => (known.has(k) ? `/atlas/browse/${k}` : undefined);
  const keys = (s: string) => issueRefs(s, href).map((r) => s.slice(r.from, r.to));
  expect(keys("See PLNR-27, (INFRA-3) and PLNR-99.")).toStrictEqual(["PLNR-27", "INFRA-3"]);
  for (const s of [
    "xPLNR-27",
    "a/PLNR-27",
    "file.PLNR-27",
    "PLNR-27-2",
    "PLNR-27x",
    "plnr-27",
    "PLNR-027",
    "#PLNR-27",
    "@PLNR-27",
  ])
    expect(keys(s), s).toStrictEqual([]);

  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const md = "Fixes PLNR-27 and PLNR-99, see `PLNR-27` and [PLNR-27](https://x.y/).\n\n```\nPLNR-27\n```\n";
  const doc = fromMarkdown(md);
  const host = document.createElement("div");
  host.append(renderDoc(doc, { issueHref: href }, document as unknown as Document) as never);
  const refs = [...host.querySelectorAll("a.issue-ref")];
  expect(refs.map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("data-issue")])).toStrictEqual([
    ["PLNR-27", "/atlas/browse/PLNR-27", "PLNR-27"],
  ]);
  expect(host.querySelector("p")!.textContent).toBe("Fixes PLNR-27 and PLNR-99, see PLNR-27 and PLNR-27.");
  expect(toMarkdown(doc), "the text is stored as typed").toBe(md);

  const v = fakeView("Fixes PLNR-27", { issueHref: href });
  const drawn = () => issueRefKeys(v.state);
  expect(drawn()).toStrictEqual(["PLNR-27"]);
  v.dispatch(v.state.tr.setSelection(TextSelection.atEnd(v.state.doc)));
  type(v, " and INFRA-3");
  expect(drawn()).toStrictEqual(["PLNR-27", "INFRA-3"]);
  type(v, "4");
  expect(drawn(), "INFRA-34 names no issue").toStrictEqual(["PLNR-27"]);
  v.dispatch(v.state.tr.delete(v.state.doc.content.size - 2, v.state.doc.content.size - 1));
  // Marks alone (code, a link) change no positions: the key is unlinked and linked again all the same.
  const code = TextSelection.create(v.state.doc, 7, 14);
  v.dispatch(v.state.tr.setSelection(code));
  commandFor("code")(v.state, v.dispatch);
  expect(drawn(), "code over PLNR-27").toStrictEqual(["INFRA-3"]);
  commandFor("code")(v.state, v.dispatch);
  expect(drawn(), "code removed").toStrictEqual(["PLNR-27", "INFRA-3"]);
  setLink("https://x.y/")(v.state, v.dispatch);
  expect(drawn(), "a link over PLNR-27").toStrictEqual(["INFRA-3"]);
  undo(v.state, v.dispatch);
  expect(drawn(), "undone").toStrictEqual(["PLNR-27", "INFRA-3"]);
  // Split the paragraph between the keys, then join it again.
  v.dispatch(v.state.tr.split(15));
  expect(drawn(), "split").toStrictEqual(["PLNR-27", "INFRA-3"]);
  v.dispatch(v.state.tr.join(16));
  expect(drawn(), "joined").toStrictEqual(["PLNR-27", "INFRA-3"]);
  // Select all and paste nearly the same text: the unchanged blocks keep their keys.
  v.dispatch(v.state.tr.split(15));
  const same = v.state.doc.content;
  v.dispatch(v.state.tr.replace(0, v.state.doc.content.size, new Slice(same, 0, 0)));
  expect(drawn(), "replaced with the same content").toStrictEqual(["PLNR-27", "INFRA-3"]);
  v.dispatch(v.state.tr.join(16));
  v.dispatch(v.state.tr.delete(7, 8));
  expect(drawn(), "LNR-27 is not a key the workspace has").toStrictEqual(["INFRA-3"]);
  // A key copied from the reader pastes as text, not as a link to its address.
  const { document: page } = parseHTML(
    `<!doctype html><html><body><p>See <a class="issue-ref" href="https://plan.example.com/a/browse/PLNR-27">PLNR-27</a></p></body></html>`,
  );
  const pasted = plain(DOMParser.fromSchema(schema).parse(page.body as unknown as HTMLElement));
  expect(toMarkdown(pasted)).toBe("See PLNR-27\n");
});

test("issue keys in the editor: a plain click opens the issue where the app can, ⌘-click a new tab (RSVA-484)", () => {
  const href = (k: string) => (k === "PLNR-27" ? `/atlas/browse/${k}` : undefined);
  const { document } = parseHTML(
    `<!doctype html><html><body><p>See <span class="issue-ref" data-issue="PLNR-27"><b>PLNR-27</b></span> now</p></body></html>`,
  );
  const onKey = document.querySelector("b");
  const beside = document.querySelector("p");
  const click = (opts: Parameters<typeof plugins>[0], target: unknown, mods: Partial<MouseEvent> = {}) => {
    const v = fakeView("See PLNR-27 now", opts);
    const p = v.state.plugins.find((x) => x.props.handleClick)!;
    return p.props.handleClick!.call(p, v as never, 6, {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target,
      ...mods,
    } as MouseEvent);
  };
  const opened: string[] = [];
  const open = (h: string) => opened.push(h);
  expect(click({ issueHref: href, openIssue: open }, onKey)).toBe(true);
  expect(opened, "a plain click opens it in place").toStrictEqual(["/atlas/browse/PLNR-27"]);
  expect(click({ issueHref: href, openIssue: open }, beside), "a click beside the key places the caret").toBe(false);
  expect(
    click({ issueHref: href, openIssue: open }, onKey, { shiftKey: true }),
    "Shift-click extends the selection",
  ).toBe(false);
  expect(click({ issueHref: href }, onKey), "without a way to open, the click places the caret").toBe(false);
  const tabs: string[] = [];
  const was = globalThis.window;
  globalThis.window = { open: (u: string) => tabs.push(u) } as never;
  try {
    expect(click({ issueHref: href, openIssue: open }, onKey, { metaKey: true })).toBe(true);
  } finally {
    globalThis.window = was;
  }
  expect([tabs, opened.length], "⌘-click opens a new tab, not in place").toStrictEqual([["/atlas/browse/PLNR-27"], 1]);
});

test("links in the editor: a click opens a new tab, with ⌘ or without; Shift- and Alt-click and a click beside do not", () => {
  const { document } = parseHTML(
    `<!doctype html><html><body><p>See <a href="https://x.dev/docs"><b>the docs</b></a> and <span class="issue-ref" data-issue="PLNR-27">PLNR-27</span></p></body></html>`,
  );
  const onLink = document.querySelector("b");
  const tabs: string[] = [];
  const click = (target: unknown, mods: Partial<MouseEvent> = {}) => {
    const v = fakeView("See [the docs](https://x.dev/docs) and PLNR-27");
    const p = v.state.plugins.find((x) => x.props.handleClick)!;
    const was = globalThis.window;
    globalThis.window = { open: (u: string) => tabs.push(u) } as never;
    try {
      return p.props.handleClick!.call(p, v as never, 6, {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target,
        ...mods,
      } as MouseEvent);
    } finally {
      globalThis.window = was;
    }
  };
  expect(click(onLink), "a plain click").toBe(true);
  expect(click(onLink, { metaKey: true }), "⌘-click").toBe(true);
  expect(tabs).toStrictEqual(["https://x.dev/docs", "https://x.dev/docs"]);
  expect(click(onLink, { shiftKey: true }), "Shift-click extends the selection").toBe(false);
  expect(click(onLink, { altKey: true })).toBe(false);
  expect(click(onLink, { button: 1 }), "the middle button is the browser's").toBe(false);
  expect(click(document.querySelector("p")), "a click beside the link places the caret").toBe(false);
  expect(click(document.querySelector(".issue-ref")), "an issue key is not this rule's").toBe(false);
  expect(tabs.length).toBe(2);
});

// ── Tables (PLNR-367) ─────────────────────────────────────────────────────────────────────────────────────────────

/** A view whose caret is in the table's cell at (row, col), with the view's line test answering yes. */
function tableView(mdText: string, row: number, col: number, opts: Parameters<typeof plugins>[0] = {}) {
  const v = Object.assign(fakeView(mdText, opts), { endOfTextblock: () => true });
  let pos = -1;
  let r = -1;
  v.state.doc.descendants((n, p) => {
    if (n.type.name === "table_row") r++;
    if (n.type.name === "table_cell" && r === row && pos < 0 && col-- === 0) pos = p + 1 + n.content.size;
    return pos < 0;
  });
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos)));
  return v;
}

const TABLE = "| a | b |\n| --- | ---: |\n| 1 | 2 |\n";
const cellText = (v: ReturnType<typeof fakeView>) => v.state.selection.$from.parent.textContent;

test("tables: Tab and Shift+Tab move between cells, Tab in the last cell adds a row, Enter goes down", () => {
  const v = tableView(TABLE, 0, 0);
  expect(press(v, "Tab")).toBeTruthy();
  expect(cellText(v)).toBe("b");
  expect(v.state.selection.empty, "the next cell's text is selected").toBe(false);
  press(v, "Tab");
  expect(cellText(v)).toBe("1");
  press(v, "Tab", { shift: true });
  expect(cellText(v)).toBe("b");
  press(v, "Tab", { shift: true });
  expect(press(v, "Tab", { shift: true }), "the first cell keeps Shift+Tab").toBeTruthy();
  expect(cellText(v)).toBe("a");

  const last = tableView(TABLE, 1, 1);
  press(last, "Tab");
  type(last, "x");
  expect(md(last), "a new row, the column's alignment kept").toBe("| a | b |\n| --- | ---: |\n| 1 | 2 |\n| x |  |\n");

  const down = tableView(TABLE, 0, 1);
  expect(press(down, "Enter")).toBeTruthy();
  expect(cellText(down)).toBe("2");
  press(down, "Enter");
  type(down, "y");
  expect(md(down), "Enter in the last row adds one").toBe("| a | b |\n| --- | ---: |\n| 1 | 2 |\n|  | y |\n");

  // Where Enter sends (a comment), Shift+Enter goes down: a cell has no line break.
  let sent = 0;
  const comment = tableView(TABLE, 0, 0, { submit: () => sent++, enterSends: true });
  press(comment, "Enter", { shift: true });
  expect(sent).toBe(0);
  expect(cellText(comment)).toBe("1");
  const description = tableView(TABLE, 0, 0);
  press(description, "Enter", { shift: true });
  expect(cellText(description), "no hard break in a cell").toBe("1");
});

test("tables: Up and Down leave the table into the block there, or a new paragraph when there is none", () => {
  const v = tableView(TABLE, 1, 0);
  expect(press(v, "ArrowDown")).toBeTruthy();
  type(v, "after");
  expect(md(v)).toBe(TABLE + "\nafter\n");
  const up = tableView("before\n\n" + TABLE, 0, 1);
  press(up, "ArrowUp");
  expect(up.state.selection.$from.parent.textContent).toBe("before");
  const top = tableView(TABLE, 0, 1);
  press(top, "ArrowUp");
  type(top, "above");
  expect(md(top)).toBe("above\n\n" + TABLE);
  const inside = tableView(TABLE, 1, 1);
  press(inside, "ArrowUp");
  expect(cellText(inside), "the cell above, the same column").toBe("b");
});

test("tables: rows and columns added and deleted from /, the last one takes the table", () => {
  const run = (v: ReturnType<typeof fakeView>, c: Parameters<typeof commandFor>[0]) =>
    expect(commandFor(c)(v.state, v.dispatch), c).toBeTruthy();
  const v = tableView(TABLE, 1, 1);
  run(v, "row_above");
  type(v, "r");
  run(v, "col_left");
  type(v, "c");
  expect(md(v)).toBe("| a |  | b |\n| --- | --- | ---: |\n|  | c | r |\n| 1 |  | 2 |\n");
  run(v, "delete_col");
  run(v, "delete_row");
  expect(md(v)).toBe(TABLE);
  run(v, "delete_table");
  expect(plain(v.state.doc)).toStrictEqual({ type: "doc", content: [{ type: "paragraph" }] });
  const one = tableView("| a |\n| --- |\n", 0, 0);
  run(one, "delete_col");
  expect(one.state.doc.firstChild!.type.name, "the last column takes the table").toBe("paragraph");
  // Outside a table these do nothing; a table does not go into a cell.
  const p = fakeView("text");
  expect(commandFor("row_below")(p.state, p.dispatch)).toBe(false);
  expect(commandFor("table")(v.state, v.dispatch), "after the paragraph that replaced the table").toBe(true);
  expect(commandFor("table")(tableView(TABLE, 0, 0).state)).toBe(false);
});

test("tables: |-- makes one, from the Markdown header row typed above it when there is one", () => {
  const empty = fakeView();
  type(empty, "|--");
  type(empty, "x");
  expect(md(empty)).toBe("| x |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n");
  const typed = fakeView("| Name | Status |\n\n");
  typed.dispatch(typed.state.tr.insert(typed.state.doc.content.size, schema.nodes.paragraph!.create()));
  typed.dispatch(typed.state.tr.setSelection(TextSelection.atEnd(typed.state.doc)));
  type(typed, "|--");
  type(typed, "Ann");
  expect(md(typed)).toBe("| Name | Status |\n| --- | --- |\n| Ann |  |\n");
  const mid = fakeView("text");
  mid.dispatch(mid.state.tr.setSelection(TextSelection.atEnd(mid.state.doc)));
  type(mid, " |--");
  expect(md(mid), "only in an empty paragraph").toBe("text |--\n");
});

test("tables: pasted Markdown and HTML tables, blocks in a pasted cell keep their text", () => {
  const md2 = markdownSlice("| a | b |\n|---|---|\n| 1 | 2 |");
  expect(md2?.content.firstChild?.type.name).toBe("table");
  const { document } = parseHTML("<html><body></body></html>");
  const host = document.createElement("div");
  host.innerHTML =
    '<table><tr><th style="text-align:right"><p>Head <b>bold</b></p><p>more</p></th></tr><tr><td><ul><li>x</li></ul><br></td></tr></table>';
  const doc = DOMParser.fromSchema(schema).parse(host as never);
  doc.check();
  expect(toMarkdown(plain(doc))).toBe("| Head **bold** more |\n| ---: |\n| x |\n");
});

test("tables: drawn as the editor draws them, checked on the server", () => {
  const { document } = parseHTML("<html><body></body></html>");
  const host = document.createElement("div");
  host.append(renderDoc(fromMarkdown(TABLE), {}, document as unknown as Document) as never);
  expect(host.innerHTML).toBe(
    '<div class="table-wrap"><table><tbody><tr><td>a</td><td data-align="right">b</td></tr><tr><td>1</td><td data-align="right">2</td></tr></tbody></table></div>',
  );
  expect(validateDoc(fromMarkdown(TABLE))).toStrictEqual(fromMarkdown(TABLE));
  const cell = (content: DocNode[], align = "") => ({
    type: "doc",
    content: [
      { type: "table", content: [{ type: "table_row", content: [{ type: "table_cell", attrs: { align }, content }] }] },
    ],
  });
  expect(() => validateDoc(cell([{ type: "hard_break" }])), "no break in a cell").toThrow(DocError);
  expect(() => validateDoc(cell([{ type: "text", text: "x" }], "justify")), "alignments are GitHub's").toThrow(
    DocError,
  );
  expect(() => validateDoc({ type: "doc", content: [{ type: "table", content: [] }] }), "a table has a row").toThrow(
    DocError,
  );
  expect(docText(fromMarkdown(TABLE))).toBe("a | b\n1 | 2");
});

test("a drop takes files from outside the page; an image the page drags goes to ProseMirror (PLNR-386)", () => {
  const taken: File[][] = [];
  const plugin = uploadPlugin((files) => (taken.push(files), files.map(() => Promise.resolve(null))));
  const v = { ...fakeView("Text"), posAtCoords: () => ({ pos: 1, inside: -1 }), isDestroyed: false };
  v.state = EditorState.create({ doc: v.state.doc, plugins: [plugin] });
  const image = new File([new Uint8Array(4)], "image.png", { type: "image/png" });
  const drop = (types: string[]) =>
    plugin.props.handleDrop!.call(
      plugin,
      v as never,
      { dataTransfer: { types, files: [image] }, clientX: 0, clientY: 0 } as never,
      Slice.empty,
      false,
    );
  // Chrome's drop of an <img> dragged from another editor (measured in PLNR-352): the file is there beside the page's mark.
  expect(drop(["text/plain", "text/html", PAGE_DRAG, "Files"])).toBe(false);
  expect(taken.length).toBe(0);
  expect(drop(["Files"])).toBe(true);
  expect(taken).toStrictEqual([[image]]);
});

test("several files dropped into an empty paragraph all arrive: the first image does not take the others' places with it", async () => {
  const src = (n: number) => `/files/acme/${String(n).repeat(64)}`;
  const onFiles = (files: File[]) => files.map((f, i) => Promise.resolve({ src: src(i + 1), alt: f.name }));
  const images = async (md: string, pos: number) => {
    const v = {
      state: EditorState.create({ doc: Node.fromJSON(schema, fromMarkdown(md)), plugins: [uploadPlugin(onFiles)] }),
      isDestroyed: false,
      dispatch: (tr: Transaction) => void (v.state = v.state.apply(tr)),
    };
    upload(
      v as never,
      ["a", "b", "c"].map((n) => new File([new Uint8Array(4)], n, { type: "image/png" })),
      pos,
      onFiles,
    );
    await new Promise((r) => setTimeout(r));
    return plain(v.state.doc).content!.map((n) => (n.type === "image" ? (n.attrs!.alt as string) : n.type));
  };
  // An empty comment: the pictures and nothing else, as one picture alone leaves it.
  expect(await images("", 1)).toStrictEqual(["a", "b", "c"]);
  expect(await images("Text", 5)).toStrictEqual(["paragraph", "a", "b", "c"]);
});
