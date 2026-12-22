import { expect, test } from "bun:test";
import { mockMethod } from "../test/mock.ts";
import { mailerFromEnv, mailText } from "../auth/mail.ts";
import { html, Html, when, whenParts } from "./template.ts";
import { SAMPLE_ORIGIN, sampleMails } from "./samples.ts";

const plain = sampleMails({ person: "Robin", workspace: "beacon", passkey: "MacBook", userAgent: "Chrome" });
const hostile = "<img src=x onerror=alert(1)>\"'&";
const attacked = sampleMails({ person: hostile, workspace: hostile, passkey: hostile, userAgent: hostile });

test("html escapes values and keeps marked-up parts", () => {
  expect(html`<b title="${`"><i>`}">${"a&b"}</b>`.value).toBe('<b title="&quot;&gt;&lt;i&gt;">a&amp;b</b>');
  expect(html`<p>${html`<b>${"<"}</b>`}${null}${false}${["x", 1]}</p>`.value).toBe("<p><b>&lt;</b>x1</p>");
  expect(html`` instanceof Html).toBeTruthy();
});

for (const [name, mail] of Object.entries(attacked)) {
  test(`${name}: a person's words stay text in the HTML`, () => {
    expect(mail.html).not.toMatch(/<img src=x/);
    expect(mail.html).not.toMatch(/onerror=alert\(1\)>/);
    expect(mail.subject + mail.text).not.toMatch(/[\r\n]{1}<img/);
  });
}

for (const [name, mail] of Object.entries(plain)) {
  test(`${name}: a whole email in both themes`, () => {
    expect(mail.html).toMatch(/^<!doctype html>/);
    expect(mail.html).toMatch(/<meta name="color-scheme" content="light dark">/);
    expect(mail.html).toMatch(/@media \(prefers-color-scheme:dark\)/);
    expect(mail.html).toMatch(/@media \(max-width:480px\)/);
    // A client that drops the dark block must not take the phone rules with it.
    expect(mail.html.match(/<style>/g)?.length).toBe(2);
    expect(mail.html.includes(`src="${SAMPLE_ORIGIN}/mail-mark-light.png"`)).toBeTruthy();
    expect(mail.html.includes(`src="${SAMPLE_ORIGIN}/mail-mark-dark.png"`)).toBeTruthy();
    expect(mail.html).toMatch(/>recursiva</);
    expect(mail.text.length > 40).toBeTruthy();
    expect(mail.text).not.toMatch(/</);
    expect(mail.subject + mail.text + mail.html).not.toMatch(/Planner|PLNR(?!-)/);
  });
}

test("a name cannot reorder or hide the mail's text; joiners stay", () => {
  expect(mailText("Ann\u202egnp.exe\u2066x\u2069\u200b\u200f\ufeff")).toBe("Anngnp.exex");
  expect(mailText("\u{1f468}\u200d\u{1f469} Ann")).toBe("\u{1f468}\u200d\u{1f469} Ann");
});

test("the code is first in the subject, in the text, and copies as six digits", () => {
  for (const [name, code, subject] of [
    ["sign-in-code", "481207", "481207 is your recursiva code"],
    ["email-code", "735190", "735190 confirms your new recursiva email"],
  ] as const) {
    const m = plain[name]!;
    expect(m.subject).toBe(subject);
    const cell = /<td class="code [^>]*>(.*?)<\/td>/.exec(m.html)?.[1] ?? "";
    expect(cell.replace(/<[^>]*>/g, ""), "nothing but the digits between the tags").toBe(code);
    expect(cell, "the threes are apart by padding").toMatch(/padding-left/);
  }
  const m = plain["sign-in-code"]!;
  expect(m.text).toMatch(/^Your sign-in code: 481207\n/);
  expect(m.text).toMatch(/expires at 09:22 UTC/);
});

test("the link is a button and stays readable in the open", () => {
  for (const name of ["sign-in-link", "invite"]) {
    const m = plain[name]!;
    const link = /https:\S+/.exec(m.text)![0].replaceAll("&", "&amp;");
    expect(m.html.includes(`href="${link}"`), link).toBeTruthy();
    expect(m.html.includes(`${link}</span>`), link).toBeTruthy();
  }
});

test("a new sign-in sends the person to the settings page by its name, Security (PLNR-403)", () => {
  const m = plain["new-sign-in"]!;
  for (const part of [m.text, m.html])
    expect(part.includes("sign that session out in Settings › Security,")).toBeTruthy();
  for (const mail of Object.values(plain)) expect(mail.text + mail.html).not.toMatch(/Security and sessions/);
});

test("the passkey and Telegram notices tell the person to sign out other devices (RSVA-249)", () => {
  for (const name of ["passkey", "telegram-linked", "telegram-group-linked", "new-sign-in", "token-made-own"]) {
    const m = plain[name]!;
    for (const part of [m.text, m.html])
      expect(part, name).toMatch(/sign (out your other devices|that session out) in Settings › Security/);
  }
});

test("a new token's notice names the token, whom it acts as, its access and expiry, and how to revoke it (RSVA-188)", () => {
  const agent = plain["token-made"]!;
  expect(agent.subject).toBe('An API token was made for Robin in "beacon"');
  for (const part of [agent.text, agent.html]) {
    expect(part).toMatch(/claude@example\.com/);
    expect(part).toMatch(/issues\.write, labels\.write/);
    expect(part).toMatch(/Jan 31, 2027/);
    expect(part).toMatch(/kim@example\.net/);
    expect(part).toMatch(/revoke it in Settings › API tokens of (&quot;|")beacon/);
  }
  const own = plain["token-made-own"]!;
  expect(own.subject).toBe('An API token was made for your recursiva account in "beacon"');
  expect(own.text).toMatch(/It acts as you with read access, with no expiry\./);
  expect(own.html).toMatch(/Never/);
});

test("a widened token's notice names the access before and after and who widened it (RSVA-507)", () => {
  const m = plain["token-widened"]!;
  expect(m.subject).toBe(`The access of Robin's API token was widened in "beacon"`);
  expect(m.text).toMatch(/^The access of the API token .+ was widened in "beacon"/);
  expect(m.text).toMatch(
    /It now acts as the agent Robin \(claude@example\.com\) with write access \(before: read access and issues\.write\), until Jan 31, 2027\./,
  );
  expect(m.text).toMatch(/If nobody meant to widen it, revoke it in Settings › API tokens of "beacon"/);
  for (const label of ["Before", "Widened by"]) expect(m.html.includes(label), label).toBeTruthy();
  expect(m.html.includes("kim@example.net")).toBeTruthy();
});

test("an invite names the workspace, the address and the day it ends", () => {
  const m = plain.invite!;
  expect(m.subject).toBe('Robin invited you to "beacon"');
  expect(m.text).toMatch(/as a member\./);
  expect(m.text).toMatch(/only for kim@example\.net/);
  expect(m.html).toMatch(/Nov 9, 2026, in 7 days/);
});

test("no origin, no logo", async () => {
  const { signInCodeMail } = await import("./emails.ts");
  const m = signInCodeMail("a@b.c", "000000", new Date(0), "", new Date(0));
  expect(m.html).not.toMatch(/<img/);
});

test("Resend gets both parts", async () => {
  const bodies: Record<string, unknown>[] = [];
  mockMethod(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(init!.body as string) as Record<string, unknown>);
    return new Response("{}");
  });
  await mailerFromEnv({ RESEND_API_KEY: "re_test", RSVA_MAIL_FROM: "a@b.c" }, () => {})(plain.passkey!);
  expect(bodies[0]!.from).toBe("recursiva <a@b.c>");
  expect(bodies[0]!.text).toBe(plain.passkey!.text);
  expect(bodies[0]!.html).toBe(plain.passkey!.html);
});

test("a time in a mail reads the same on every engine: the date, then the clock in UTC", () => {
  const d = new Date("2026-11-03T09:22:41Z");
  expect(when(d)).toBe("Nov 3, 09:22 UTC");
  expect(whenParts(d)).toStrictEqual({ date: "Nov 3", clock: "09:22 UTC" });
});
