import { expect, test } from "bun:test";
import type { Fetch } from "@rsva/protocol";
import { TelegramError, telegramApi, webhookSecret } from "./api.ts";

/** Telegram as a fetch: records the request and answers with `body`. */
function fake(body: unknown) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
    return new Response(JSON.stringify(body));
  }) as Fetch;
  return { calls, fetchFn };
}

test("a message goes as HTML without a link preview, silently when asked", async () => {
  const t = fake({ ok: true, result: { message_id: 1 } });
  expect(await telegramApi("123:abc", t.fetchFn).send(42, "<b>hi</b>", { silent: true }), "the message id").toBe(1);
  expect(t.calls[0]!.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
  expect(t.calls[0]!.body).toStrictEqual({
    chat_id: 42,
    text: "<b>hi</b>",
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    disable_notification: true,
  });
});

test("a blocked bot or a gone chat is for good; a rate limit is not", async () => {
  const refusal = async (code: number, description: string) =>
    telegramApi("t", fake({ ok: false, error_code: code, description }).fetchFn)
      .send(1, "x")
      .then(
        () => expect.unreachable("sent"),
        (e: unknown) => e as TelegramError,
      );
  expect((await refusal(403, "Forbidden: bot was blocked by the user")).permanent).toBe(true);
  expect((await refusal(400, "Bad Request: chat not found")).permanent).toBe(true);
  expect((await refusal(429, "Too Many Requests: retry after 5")).permanent).toBe(false);
  expect((await refusal(400, "Bad Request: can't parse entities")).permanent).toBe(false);
  expect((await refusal(403, "Forbidden: bot was blocked by the user")).reason).toBe("Bot blocked");
  expect((await refusal(403, "Forbidden: bot was kicked from the group chat")).reason).toBe("Bot removed");
  expect((await refusal(403, "Forbidden: user is deactivated")).reason).toBe("Account deleted");
});

test("a rate limit names its wait (RSVA-212)", async () => {
  const refusal = (body: unknown) =>
    telegramApi("t", fake(body).fetchFn)
      .send(1, "x")
      .then(
        () => expect.unreachable("sent"),
        (e: unknown) => e as TelegramError,
      );
  const e = await refusal({
    ok: false,
    error_code: 429,
    description: "Too Many Requests: retry after 7",
    parameters: { retry_after: 7 },
  });
  expect(e.retryAfter).toBe(7);
  expect(e.permanent).toBe(false);
  expect(
    (await refusal({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" })).retryAfter,
  ).toBe(undefined);
});

test("a group that became a supergroup names its new id and is not refused for good", async () => {
  const e = await telegramApi(
    "t",
    fake({
      ok: false,
      error_code: 400,
      description: "Bad Request: group chat was upgraded to a supergroup chat",
      parameters: { migrate_to_chat_id: -1001 },
    }).fetchFn,
  )
    .send(-1, "x")
    .then(
      () => expect.unreachable("sent"),
      (e: unknown) => e as TelegramError,
    );
  expect(e.migrateTo).toBe(-1001);
  expect(e.permanent).toBe(false);
});

test("the bot's name is asked once; the webhook secret fits Telegram's alphabet", async () => {
  const t = fake({ ok: true, result: { username: "plnr_bot" } });
  const api = telegramApi("t", t.fetchFn);
  expect(await api.username()).toBe("plnr_bot");
  expect(await api.username()).toBe("plnr_bot");
  expect(t.calls.length).toBe(1);
  expect(webhookSecret("123:abc")).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

test("pictures go as an upload under their message, silently: one as a photo, more as an album (RSVA-652)", async () => {
  const calls: { url: string; form: FormData }[] = [];
  const answers: unknown[] = [{ message_id: 7 }, [{ message_id: 8 }, { message_id: 9 }]];
  const api = telegramApi("123:abc", (async (url: string, init: RequestInit) => {
    calls.push({ url, form: init.body as FormData });
    return new Response(JSON.stringify({ ok: true, result: answers.shift() }));
  }) as Fetch);
  const png = { bytes: Buffer.from("png bytes"), mime: "image/png" };
  const jpeg = { bytes: Buffer.from("jpeg bytes"), mime: "image/jpeg" };

  expect(await api.sendPictures(42, [png], 5)).toStrictEqual([7]);
  const one = calls[0]!;
  expect(one.url).toBe("https://api.telegram.org/bot123:abc/sendPhoto");
  expect([one.form.get("chat_id"), one.form.get("disable_notification")]).toStrictEqual(["42", "true"]);
  expect(JSON.parse(one.form.get("reply_parameters") as string)).toStrictEqual({
    message_id: 5,
    allow_sending_without_reply: true,
  });
  const photo = one.form.get("photo") as File;
  expect([photo.type, await photo.text()]).toStrictEqual(["image/png", "png bytes"]);

  expect(await api.sendPictures(42, [png, jpeg], 5), "the ids in order").toStrictEqual([8, 9]);
  const album = calls[1]!;
  expect(album.url).toBe("https://api.telegram.org/bot123:abc/sendMediaGroup");
  expect(JSON.parse(album.form.get("media") as string)).toStrictEqual([
    { type: "photo", media: "attach://p0" },
    { type: "photo", media: "attach://p1" },
  ]);
  expect([await (album.form.get("p0") as File).text(), (album.form.get("p1") as File).type]).toStrictEqual([
    "png bytes",
    "image/jpeg",
  ]);
});

test("registering the webhook at start keeps the updates Telegram queued while the server restarted", async () => {
  // The server registers on every start: dropping pending updates there lost every message and button press sent
  // during a deploy, silently. A second delivery of one that was half done is a replay (txIdOfMessage).
  const t = fake({ ok: true, result: true });
  await telegramApi("123:abc", t.fetchFn).setWebhook("https://example.test/api/telegram/webhook", "s");
  expect(t.calls[0]!.url).toBe("https://api.telegram.org/bot123:abc/setWebhook");
  expect(t.calls[0]!.body.drop_pending_updates).toBeUndefined();
});
