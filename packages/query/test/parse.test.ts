import { describe, expect, test } from "bun:test";
import {
  describeDateRange,
  formatQuery,
  isEmptyFilter,
  namesOrder,
  parseQuery,
  resolveDateExpr,
  withOrder,
  type Filter,
} from "../src/index.ts";
import { ctx, L, projectMap, S, U } from "./fixture.ts";

const c = ctx();
const parse = (q: string) => parseQuery(q, c);

describe("parseQuery", () => {
  test("the example from the plan", () => {
    const { filter, errors } = parse(
      'state:"In Review" assignee:me priority:high,urgent label:security due:<2026-11-01 dark mode',
    );
    expect(errors).toStrictEqual([]);
    expect(filter).toStrictEqual({
      state: [S.review.id],
      assignee: ["me"],
      priority: [2, 1],
      label: [L.security.id],
      dueDate: { to: "2026-10-31" },
      text: "dark mode",
    });
  });

  test("names are case-insensitive; aliases of keys", () => {
    const { filter, errors } = parse("status:todo,DONE labels:BUG assignees:zoe author:bot group:started,completed");
    expect(errors).toStrictEqual([]);
    expect(filter).toStrictEqual({
      state: [S.todo.id, S.done.id],
      label: [L.bug.id],
      assignee: [U.zoe.id],
      createdBy: [U.bot.id],
      stateGroup: ["started", "completed"],
    });
  });

  test("users by name, email or email name; none and me", () => {
    expect(parse('assignee:"Zoe Quinn",a@example.com,bot,none').filter.assignee).toStrictEqual([
      U.zoe.id,
      U.alex.id,
      U.bot.id,
      "none",
    ]);
    expect(parse("author:me").filter.createdBy).toStrictEqual(["me"]);
    expect(parse("label:none").filter.label).toStrictEqual(["none"]);
  });

  test("quoted values are names, never keywords", () => {
    const r = parse('label:"none"');
    expect(r.filter.label).toBe(undefined);
    expect(r.errors[0]!.message).toBe('No label named "none"');
  });

  test("repeated keys add up (any of)", () => {
    expect(parse("label:bug label:security label:bug").filter.label).toStrictEqual([L.bug.id, L.security.id]);
  });

  test("ids are accepted", () => {
    expect(parse(`state:${S.todo.id} label:${L.bug.id}`).filter).toStrictEqual({
      state: [S.todo.id],
      label: [L.bug.id],
    });
  });

  test("free text keeps quoted phrases; text-only queries", () => {
    expect(parse('fix "dark mode"  now').filter).toStrictEqual({ text: 'fix "dark mode" now' });
    expect(parse("   ").filter).toStrictEqual({});
    expect(parse('priority:high "a:b"').filter).toStrictEqual({ priority: [2], text: '"a:b"' });
  });

  test("unknown key: error with suggestion, the rest still applies", () => {
    const q = "stat:Todo priority:high";
    const { filter, errors } = parse(q);
    expect(filter).toStrictEqual({ priority: [2] });
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toBe('Unknown filter "stat:"');
    expect(errors[0]!.suggestions).toStrictEqual(["state:"]);
    expect(q.slice(errors[0]!.start, errors[0]!.end)).toBe("stat:");
  });

  test("unknown value: error points at the value and suggests names", () => {
    const q = 'state:Todo,"In Reveiw" label:secuirty assignee:zoey priority:hihg';
    const { filter, errors } = parse(q);
    expect(filter).toStrictEqual({ state: [S.todo.id] });
    expect(errors.map((e) => [e.message, q.slice(e.start, e.end), e.suggestions])).toStrictEqual([
      ['No state named "In Reveiw"', '"In Reveiw"', ['"In Review"']],
      ['No label named "secuirty"', "secuirty", ["security"]],
      ['No member named "zoey"', "zoey", []],
      ['No priority named "hihg"', "hihg", ["high"]],
    ]);
  });

  test("prefix suggestions", () => {
    expect(parse("assignee:zo").errors[0]!.suggestions).toStrictEqual(['"Zoe Quinn"']);
    expect(parse("label:needs").errors[0]!.suggestions).toStrictEqual(['"needs owner"']);
  });

  test("missing values and bad dates", () => {
    expect(parse("state:").errors[0]!.message).toBe('"state:" needs a value');
    const bad = parse("due:soon");
    expect(bad.errors[0]!.message).toBe('Not a date expression: "soon"');
    expect(parse("due:2026-02-30").errors[0]!.message).toBe('Not a date expression: "2026-02-30"');
    expect(parse("due:2026-11-01..2026-10-01").errors[0]!.message).toBe(
      "The range ends before it starts: 2026-11-01 > 2026-10-01",
    );
    expect(parse("due:next-wek").errors[0]!.suggestions).toStrictEqual(["next-week"]);
  });

  test("an unterminated quote runs to the end", () => {
    expect(parse('state:"In Review').filter).toStrictEqual({ state: [S.review.id] });
  });
});

describe("dates", () => {
  const today = "2026-10-27"; // a Tuesday
  const r = (e: string) => {
    const x = resolveDateExpr(e, today);
    return "range" in x ? x.range : x;
  };
  test("days and comparisons", () => {
    expect(r("2026-11-01")).toStrictEqual({ from: "2026-11-01", to: "2026-11-01" });
    expect(r("<2026-11-01")).toStrictEqual({ to: "2026-10-31" });
    expect(r("<=2026-11-01")).toStrictEqual({ to: "2026-11-01" });
    expect(r(">2026-10-31")).toStrictEqual({ from: "2026-11-01" });
    expect(r(">=2026-10-31")).toStrictEqual({ from: "2026-10-31" });
    expect(r("2026-10-01..2026-10-31")).toStrictEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(r("..2026-10-31")).toStrictEqual({ to: "2026-10-31" });
    expect(r("2026-12-31..")).toStrictEqual({ from: "2026-12-31" });
  });
  test("relative presets keep their text", () => {
    expect(r("today")).toStrictEqual({ from: today, to: today, preset: "today" });
    expect(r("Yesterday")).toStrictEqual({ from: "2026-10-26", to: "2026-10-26", preset: "yesterday" });
    expect(r("<today")).toStrictEqual({ to: "2026-10-26", preset: "<today" });
    expect(r("last-7-days")).toStrictEqual({ from: "2026-10-21", to: today, preset: "last-7-days" });
    expect(r("last-30-days")).toStrictEqual({ from: "2026-09-28", to: today, preset: "last-30-days" });
    expect(r("next-1-week")).toStrictEqual({ from: today, to: "2026-11-02", preset: "next-1-week" });
    expect(r("next-2-weeks")).toStrictEqual({ from: today, to: "2026-11-09", preset: "next-2-weeks" });
    expect(r("this-week")).toStrictEqual({ from: "2026-10-26", to: "2026-11-01", preset: "this-week" });
    expect(r("last-week")).toStrictEqual({ from: "2026-10-19", to: "2026-10-25", preset: "last-week" });
    expect(r("next-month")).toStrictEqual({ from: "2026-11-01", to: "2026-11-30", preset: "next-month" });
    expect(r("last-month")).toStrictEqual({ from: "2026-09-01", to: "2026-09-30", preset: "last-month" });
    expect(r("next-1-month")).toStrictEqual({ from: today, to: "2026-11-27", preset: "next-1-month" });
  });
  test("weeks start on the Profile's first day (RSVA-13)", () => {
    const w = (e: string, first: number) => {
      const x = resolveDateExpr(e, today, first);
      return "range" in x ? x.range : x;
    };
    expect(w("this-week", 0), "Sunday").toStrictEqual({ from: "2026-10-25", to: "2026-10-31", preset: "this-week" });
    expect(w("this-week", 6), "Saturday").toStrictEqual({ from: "2026-10-24", to: "2026-10-30", preset: "this-week" });
    expect(w("next-week", 0)).toStrictEqual({ from: "2026-11-01", to: "2026-11-07", preset: "next-week" });
    expect(w("this-week", 2), "the first day itself").toStrictEqual({
      from: today,
      to: "2026-11-02",
      preset: "this-week",
    });
    expect(parseQuery("due:this-week", ctx({ weekStart: 0 })).filter.dueDate).toStrictEqual({
      from: "2026-10-25",
      to: "2026-10-31",
      preset: "this-week",
    });
  });
  test("none: no such date, for due and start only (RSVA-13)", () => {
    expect(r("none")).toStrictEqual({ none: true });
    expect(parse("due:none start:None").filter).toStrictEqual({ dueDate: { none: true }, startDate: { none: true } });
    expect(formatQuery(parse("due:none").filter, ctx())).toBe("due:none");
    expect(describeDateRange({ none: true })).toBe("No date");
    expect(parse("created:none").errors[0]!.message).toBe('"created:none" finds nothing: every issue has one');
    expect(parse("updated:none").filter.updatedAt).toBe(undefined);
    // Closed (RSVA-576): a date as the others take it, and `none` for what was never closed.
    expect(parse("closed:2026-10-21 completed:none").filter).toStrictEqual({ completedAt: { none: true } });
    expect(formatQuery(parse("group:completed closed:2026-10-21").filter, ctx())).toBe(
      "group:completed closed:2026-10-21",
    );
  });
  test("month arithmetic clamps", () => {
    const x = resolveDateExpr("next-1-month", "2026-01-31");
    expect("range" in x && x.range.to).toStrictEqual("2026-02-28");
  });
  test("descriptions for chips", () => {
    expect(describeDateRange({ preset: "<today" })).toBe("Overdue");
    expect(describeDateRange({ preset: "last-7-days" })).toBe("Last 7 days");
    expect(describeDateRange({ from: "2026-10-01", to: "2026-10-31" })).toBe("2026-10-01 – 2026-10-31");
    expect(describeDateRange({ to: "2026-10-31" })).toBe("On or before 2026-10-31");
  });
});

describe("formatQuery", () => {
  const roundTrip = (f: Filter) => {
    const text = formatQuery(f, c);
    const back = parseQuery(text, c);
    expect(back.errors, text).toStrictEqual([]);
    expect(back.filter, text).toStrictEqual(f);
    expect(formatQuery(back.filter, c)).toBe(text);
    return text;
  };

  test("canonical order and quoting", () => {
    const text = roundTrip({
      text: 'dark "mode"',
      label: [L.needsOwner.id, L.bug.id],
      priority: [1, 0],
      state: [S.review.id],
      assignee: ["me", U.zoe.id, "none"],
      createdBy: [U.bot.id],
      stateGroup: ["started"],
      dueDate: { to: "2026-10-31" },
      startDate: { from: "2026-10-01", to: "2026-10-01" },
      createdAt: { from: "2026-10-21", to: "2026-10-27", preset: "last-7-days" },
      updatedAt: { from: "2026-10-01" },
    });
    expect(text).toBe(
      'state:"In Review" group:started priority:urgent,none assignee:me,"Zoe Quinn",none label:"needs owner",bug author:bot ' +
        'start:2026-10-01 due:<=2026-10-31 created:last-7-days updated:>=2026-10-01 dark "mode"',
    );
  });

  test("names that look like keywords are quoted", () => {
    const named = new Map(c.labels);
    named.set("l-none", { ...L.bug, id: "l-none", name: "None" });
    const cx = { ...c, labels: named };
    expect(formatQuery({ label: ["l-none", "none"] }, cx)).toBe('label:"None",none');
    expect(parseQuery('label:"None",none', cx).filter).toStrictEqual({ label: ["l-none", "none"] });
  });

  test("unknown ids stay as ids", () => {
    expect(formatQuery({ label: ["gone"] }, c)).toBe("label:gone");
  });

  test("parse → format → parse is stable for typed queries", () => {
    for (const q of [
      'state:"In Review" assignee:me priority:high,urgent label:security due:<2026-11-01 dark mode',
      "due:<today fix",
      "created:this-week",
    ]) {
      const f1 = parseQuery(q, c).filter;
      const t = formatQuery(f1, c);
      expect(parseQuery(t, c).filter, t).toStrictEqual(f1);
    }
  });

  test("empty", () => {
    expect(formatQuery({}, c)).toBe("");
    expect(isEmptyFilter({})).toBe(true);
    expect(isEmptyFilter({ label: [], text: " " })).toBe(true);
    expect(isEmptyFilter({ dueDate: { preset: "today" } })).toBe(false);
  });
});

describe("agent and project keys (PLNR-74)", () => {
  const cx = ctx({
    projects: projectMap([{ id: "00000000-0000-4000-8000-000000000001", key: "PLNR", name: "Planner" }]),
  });

  test("agent:any,none,me and names; project by key or name", () => {
    const { filter, errors } = parseQuery("agent:any,bot project:plnr delegate:none", cx);
    expect(errors).toStrictEqual([]);
    expect(filter).toStrictEqual({
      delegate: ["any", U.bot.id, "none"],
      project: ["00000000-0000-4000-8000-000000000001"],
    });
    expect(parseQuery('project:"Planner"', cx).filter.project).toStrictEqual(["00000000-0000-4000-8000-000000000001"]);
  });

  test("round trip", () => {
    const f: Filter = { project: ["00000000-0000-4000-8000-000000000001"], delegate: ["any", U.zoe.id] };
    const text = formatQuery(f, cx);
    expect(text).toBe('project:PLNR agent:any,"Zoe Quinn"');
    expect(parseQuery(text, cx).filter).toStrictEqual(f);
  });
});

describe("a renamed project's former key (PLNR-455)", () => {
  const A = "00000000-0000-4000-8000-000000000001";
  const B = "00000000-0000-4000-8000-000000000002";

  test("project: and #KEY find the project by a key it had before; the text names it by its key now", () => {
    const cx = ctx({
      projects: projectMap([{ id: A, key: "RSVA", name: "Recursiva", formerKeys: ["PLANE", "PLNR"] }]),
    });
    const { filter, errors } = parseQuery('project:PLNR state:"In Review"', cx);
    expect(errors).toStrictEqual([]);
    expect(filter).toStrictEqual({ project: [A], state: [S.review.id] });
    expect(parseQuery("#plane fix", cx).filter).toStrictEqual({ project: [A], text: "fix" });
    expect(formatQuery(filter, cx)).toBe('project:RSVA state:"In Review"');
  });

  test("a key another project took over means the new owner, and a former key never shadows a current key or name", () => {
    // A copy mid-sync can hold the key twice: the server takes it from the old project's former keys in the same change.
    const cx = ctx({
      projects: projectMap([
        { id: A, key: "RSVA", name: "Recursiva", formerKeys: ["PLNR", "SITE"] },
        { id: B, key: "PLNR", name: "Plans" },
        { id: "00000000-0000-4000-8000-000000000003", key: "WEB", name: "Site" },
      ]),
    });
    expect(parseQuery("project:PLNR", cx).filter.project).toStrictEqual([B]);
    expect(parseQuery("project:site", cx).filter.project).toStrictEqual(["00000000-0000-4000-8000-000000000003"]);
    expect(parseQuery("project:NOPE", cx).errors[0]!.message).toMatch(/No project named "NOPE"/);
  });
});

describe("is not (PLNR-74)", () => {
  test("-key:values parse into not, format back, and mix with the positive keys", () => {
    const { filter, errors } = parse("-label:security,bug group:started -status:Done");
    expect(errors).toStrictEqual([]);
    expect(filter).toStrictEqual({
      stateGroup: ["started"],
      not: { label: [L.security.id, L.bug.id], state: [S.done.id] },
    });
    const text = formatQuery(filter, c);
    expect(text).toBe("-state:Done group:started -label:security,bug");
    expect(parse(text).filter).toStrictEqual(filter);
    expect(isEmptyFilter({ not: { label: [L.bug.id] } })).toBe(false);
  });

  test("dates are not negated; a lone minus word stays text", () => {
    expect(parse("-due:today").errors[0]!.message).toMatch(/not supported/);
    expect(parse("-x fix").filter.text).toBe("-x fix");
  });
});

describe("short forms (PLNR-359; on everywhere since RSVA-368)", () => {
  const cx = ctx({
    projects: projectMap([{ id: "00000000-0000-4000-8000-000000000001", key: "PLNR", name: "Planner" }]),
  });
  const short = (q: string) => parseQuery(q, cx);

  test("#project @who !priority +label at a word's start, the rest is text", () => {
    const { filter, errors } = short("Fix the login #plnr @me @zoe !high +bug,security");
    expect(errors).toStrictEqual([]);
    expect(filter).toStrictEqual({
      project: ["00000000-0000-4000-8000-000000000001"],
      assignee: ["me", U.zoe.id],
      priority: [2],
      label: [L.bug.id, L.security.id],
      text: "Fix the login",
    });
  });

  test("not inside a word, not alone, not in quotes", () => {
    expect(short('mail a@b.c about "!important" # + C#').filter).toStrictEqual({
      text: 'mail a@b.c about "!important" # + C#',
    });
    expect(short('"#plnr" fix').filter).toStrictEqual({ text: '"#plnr" fix' });
  });

  test("the filter bar's line: #project !priority and text; formatQuery writes the long keys", () => {
    const { filter, errors } = short("#plnr !high fix");
    expect(errors).toStrictEqual([]);
    expect(filter).toStrictEqual({ project: ["00000000-0000-4000-8000-000000000001"], priority: [2], text: "fix" });
    expect(formatQuery(filter, cx)).toBe("project:PLNR priority:high fix");
  });

  test("formatQuery quotes a word of text that would read as a key, so it reads back as text", () => {
    const f = { text: '#123 +1 fix "two words" a@b.c' };
    const text = formatQuery(f, cx);
    expect(text).toBe('"#123" "+1" fix "two words" a@b.c');
    expect(short(text)).toStrictEqual({ filter: { text }, errors: [] });
  });

  test("a sign being typed completes as its key does: projects after #, people after @, priorities after !, labels after +", () => {
    for (const [q, want] of [
      ["#pl", "PLNR"],
      ["@zo", '"Zoe Quinn"'],
      ["!hi", "high"],
      ["+bu", "bug"],
    ] as const) {
      const e = short(q).errors[0]!;
      expect([e.start, e.end], q).toStrictEqual([1, q.length]);
      expect(e.suggestions[0], q).toBe(want);
    }
  });

  test("an unknown name is an error with suggestions; long keys still work", () => {
    const { filter, errors } = short('!urgnt @"Zoe Quinn" state:todo');
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toBe('No priority named "urgnt"');
    expect(errors[0]!.suggestions).toStrictEqual(["urgent"]);
    expect(filter).toStrictEqual({ assignee: [U.zoe.id], state: [S.todo.id] });
  });
});

describe("order (PLNR-401)", () => {
  test("order: says the order and filters nothing; sort: and the OrderBy names are the same", () => {
    expect(parse("label:bug order:priority fix")).toStrictEqual({
      filter: { label: [L.bug.id], text: "fix" },
      errors: [],
      order: "priority",
    });
    expect(parse("sort:Due").order).toBe("dueDate");
    expect(parse("order:updatedAt").order).toBe("updatedAt");
    expect(parse("order:created order:start").order, "the last one wins").toBe("startDate");
    expect(parse("label:bug").order, "no order: the screen keeps its own").toBe(undefined);
  });

  test("a wrong order is an error with suggestions, and the rest of the query still applies", () => {
    const typo = parse("label:bug order:prio");
    expect(typo.filter).toStrictEqual({ label: [L.bug.id] });
    expect(typo.order).toBe(undefined);
    expect(typo.errors.map((e) => [e.message, e.suggestions])).toStrictEqual([['No order named "prio"', ["priority"]]]);
    expect(parse("order:").errors[0]!.suggestions, "bare order: offers them all").toStrictEqual([
      "updated",
      "created",
      "priority",
      "due",
      "start",
      "manual",
    ]);
    expect(parse("-order:priority").errors[0]!.message).toMatch(/not supported/);
    expect(parse("order:priority,due").errors[0]!.message).toMatch(/one order/);
    expect(parse("ordr:due").errors[0]!.suggestions).toStrictEqual(["order:"]);
  });

  test("formatQuery writes it after the filters and before the text; withOrder sets or takes it out, the rest as typed", () => {
    const q = formatQuery({ label: [L.bug.id], text: "fix" }, c, "dueDate");
    expect(q).toBe("label:bug order:due fix");
    expect(parse(q)).toStrictEqual({ filter: { label: [L.bug.id], text: "fix" }, errors: [], order: "dueDate" });
    expect(withOrder('state:"In Review"  sort:due fix', "priority")).toBe('state:"In Review" fix order:priority');
    expect(withOrder("order:due -label:bug", null)).toBe("-label:bug");
    expect(namesOrder("label:bug sort:x")).toBe(true);
    expect(namesOrder("label:bug sorted")).toBe(false);
  });
});
