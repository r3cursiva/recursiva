import { expect, test } from "bun:test";
import { commentLine, inboxEvent, INBOX_TEXT_MAX, type InboxContext } from "../src/inbox.ts";

test("a comment reads as one plain line: mentions and links as their text, marks off, cut to the limit", () => {
  expect(
    commentLine("## Done\n\n- [x] **deployed** to `prod`, see [the run](https://x.test/1)\n> quoted ![shot](a.png)"),
  ).toBe("Done deployed to prod, see the run quoted");
  expect(commentLine("[@Ann](mention:0190a000-0000-7000-8000-000000000001) take a look")).toBe("@Ann take a look");
  const long = commentLine("word ".repeat(100));
  expect(long.length <= INBOX_TEXT_MAX).toBe(true);
  expect(long.endsWith("…")).toBe(true);
  expect(commentLine("![only a picture](a.png)")).toBe("");
});

test("a comment's event carries its first line; a state change carries none", () => {
  const ctx: InboxContext = {
    me: "me",
    issue: () => ({ createdById: "me", assigneeIds: [] }),
    stage: () => undefined,
    group: () => undefined,
    reviews: () => false,
    commented: () => false,
    inThread: () => false,
    mark: () => undefined,
  };
  const comment = inboxEvent(
    {
      id: 7,
      m: "Comment",
      a: "I",
      mid: "c1",
      by: "bot",
      d: { issueId: "i1", body: "Tests pass, **opening** a pull request" },
    },
    undefined,
    "2026-11-10T00:00:00Z",
    ctx,
  );
  expect(comment).toStrictEqual({
    id: 7,
    by: "bot",
    at: "2026-11-10T00:00:00Z",
    issueId: "i1",
    commentId: "c1",
    kind: "comment",
    text: "Tests pass, opening a pull request",
  });
  const moved = inboxEvent(
    { id: 8, m: "Issue", a: "U", mid: "i1", by: "bot", d: { stateId: "done" } },
    [],
    "2026-11-10T00:00:00Z",
    ctx,
  );
  expect(moved && "text" in moved).toBe(false);
});

test("Done is news unless the viewer chose it: out of approval for nobody, out of review not for who reviews", () => {
  const stages: Record<string, "progress" | "review" | "approved"> = {
    doing: "progress",
    review: "review",
    approved: "approved",
  };
  const ctx = (reviews: boolean): InboxContext => ({
    me: "me",
    issue: () => ({ createdById: reviews ? "me" : "bot", assigneeIds: ["me"] }),
    stage: (id) => stages[id],
    group: (id) => (id === "done" ? "completed" : id === "cancelled" ? "cancelled" : "started"),
    reviews: () => reviews,
    commented: () => false,
    inThread: () => false,
    mark: () => undefined,
  });
  const move = (to: string, from: string | null, reviews: boolean) =>
    inboxEvent(
      { id: 9, m: "Issue", a: "U", mid: "i1", by: "github", d: { stateId: to } },
      [],
      "2026-11-10T00:00:00Z",
      ctx(reviews),
      from,
    )?.kind ?? null;
  expect(move("done", "approved", true)).toBe(null);
  expect(move("done", "approved", false), "approved was the news; Done is what it was for").toBe(null);
  expect(move("done", "review", true), "the reviewer merged it").toBe(null);
  expect(move("done", "review", false), "the one whose work it was hears it was accepted").toBe("state");
  expect(move("done", "doing", true), "closed past the review").toBe("state");
  expect(move("done", null, true), "nothing known of where it was").toBe("state");
  expect(move("cancelled", "review", true), "a refusal is news").toBe("state");
});
