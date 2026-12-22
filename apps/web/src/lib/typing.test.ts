import { expect, test } from "bun:test";
import { typedInto, typing } from "./typing.ts";

// Node has no DOM: an event target with a tag, attributes and a parent, matching the simple selectors typing.ts uses (a tag,
// [name], [name=value], [name='value'] and :not([name])).
class El extends EventTarget {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly parent: El | null;
  constructor(tag: string, attrs: Record<string, string> = {}, parent: El | null = null) {
    super();
    this.tag = tag;
    this.attrs = attrs;
    this.parent = parent;
  }
  matches(list: string): boolean {
    return list.split(",").some((s) => matchOne(this, s.trim()));
  }
  closest(list: string): El | null {
    for (let n: El | null = this; n; n = n.parent) if (n.matches(list)) return n;
    return null;
  }
}
function matchOne(el: El, selector: string): boolean {
  const m = /^([a-z]*)((?:\[[^\]]+\])*)(?::not\(\[([\w-]+)\]\))?$/.exec(selector);
  if (!m) expect.unreachable(`unsupported selector ${selector}`);
  if (m[1] && m[1] !== el.tag) return false;
  for (const [, name, value] of m[2]!.matchAll(/\[([\w-]+)(?:=([^\]]*))?\]/g)) {
    const has = el.attrs[name!];
    if (has === undefined || (value !== undefined && has !== value.replace(/^'(.*)'$/, "$1"))) return false;
  }
  return !(m[3] && m[3] in el.attrs);
}
(globalThis as { Element?: unknown }).Element = El;

const page = new El("main");
const div = (attrs: Record<string, string> = {}, parent = page) => new El("div", attrs, parent);
const key = (k: string, target: unknown) => ({ key: k, target }) as unknown as KeyboardEvent;

test("fields count as typing, other elements do not", () => {
  for (const el of [
    new El("input", {}, page),
    new El("textarea", {}, page),
    new El("select", {}, page),
    div({ contenteditable: "" }),
    div({ contenteditable: "true" }),
  ]) {
    expect(typing(el), el.tag).toBe(true);
  }
  expect(typing(new El("span", {}, div({ contenteditable: "true" }))), "inside an editor").toBe(true);
  for (const el of [page, div(), new El("button", {}, page), new El("a", {}, page), div({ contenteditable: "false" })])
    expect(typing(el), el.tag).toBe(false);
  expect(typing(null)).toBe(false);
  expect(typing(new EventTarget()), "not an element").toBe(false);
});

test("popups count as typing; a screen's own list only when asked", () => {
  for (const role of ["dialog", "menu", "listbox"])
    expect(typing(new El("button", {}, div({ role }))), role).toBe(true);
  const pageList = div({ role: "listbox", "data-page-list": "" });
  expect(typing(pageList)).toBe(false);
  expect(typing(pageList, true)).toBe(true);
});

test("a radio or a checkbox keeps only its arrows and Space", () => {
  const radio = new El("input", { type: "radio" }, page);
  const box = new El("input", { type: "checkbox" }, page);
  expect(typedInto(key("j", radio))).toBe(false);
  expect(typedInto(key("ArrowLeft", radio))).toBe(true);
  expect(typedInto(key(" ", box))).toBe(true);
  expect(typedInto(key("x", box))).toBe(false);
  expect(
    typedInto(key("x", new El("input", { type: "checkbox" }, div({ role: "dialog" })))),
    "in a dialog the dialog keeps every key",
  ).toBe(true);
});

test("typedInto counts fields, popups and the screen's own list", () => {
  expect(typedInto(key("j", new El("input", {}, page)))).toBe(true);
  expect(typedInto(key("j", div({ role: "listbox", "data-page-list": "" })))).toBe(true);
  expect(typedInto(key("j", new El("button", {}, div({ role: "menu" }))))).toBe(true);
  expect(typedInto(key("j", new El("a", {}, page)))).toBe(false);
  expect(typedInto(key("j", null))).toBe(false);
});
