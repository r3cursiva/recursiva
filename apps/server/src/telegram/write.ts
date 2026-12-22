// A change made from Telegram (PLNR-203, PLNR-205) or a reply by email (PLNR-211): a reply's comment, a /new issue. It goes through the same write path
// and checks as the same change from the browser (sync/submit.ts): the person's role in the workspace now, their write budget, the
// pipeline's own refusals. What stops it comes back as the words the bot answers with.
import type { Role } from "@rsva/policy";
import { uuidOf, uuidv7, type Op, type Via } from "@rsva/protocol";
import { sha256 } from "../auth/secret.ts";
import { html } from "../mail/template.ts";
import { submitTx } from "../sync/submit.ts";
import type { TxResult } from "../sync/write.ts";

export type Written = { ok: true; r: TxResult } | { ok: false; why: string };

/**
 * Applies `ops` as the person. `what` names the change when the role forbids it ("You cannot comment on PLNR-3"), `failed`
 * leads the pipeline's refusal ("Not posted to PLNR-3: …"). A `txId` of the delivery makes its second delivery a replay.
 * `via` is where it was written: the history says "from Telegram" or "from Email" (PLNR-369).
 */
export async function writeAs(
  workspaceId: string,
  userId: string,
  role: Role,
  ops: Op[],
  what: string,
  failed: string,
  txId: string = uuidv7(),
  via: Via = "telegram",
): Promise<Written> {
  // A linked chat writes like a token, not a signed-in browser: never the rules agents work under (packages/policy).
  const out = (await submitTx({
    workspaceId,
    userId,
    txId,
    ops,
    viewer: () => ({ role, scope: "write" }),
    signedIn: false,
    via,
  }))!;
  if (out.ok) return out;
  const no = out.refused;
  if (no.by === "budget") return { ok: false, why: "Too many changes at once. Try again in a minute." };
  return {
    ok: false,
    why: no.by === "rights" ? html`You cannot ${what}: ${no.msg}.`.value : html`${failed}: ${no.msg}`.value,
  };
}

/**
 * The txId of the write a Telegram message asks for (a /new, a reply that becomes a comment, a draft's Create button by
 * the draft): Telegram sends an update again when it got no 2xx, and a button can be pressed twice, so the second is a
 * replay of the first. A message is its chat, its number there and its date: the number alone could come back from
 * another bot in the same chat. Without a number (never from Telegram) it is a fresh id, as before.
 */
export function txIdOfMessage(m: { chat: { id: number }; message_id?: number; date?: number }): string {
  if (m.message_id === undefined) return uuidv7();
  return uuidOf(Buffer.from(sha256(`rsva-telegram:${m.chat.id}:${m.message_id}:${m.date ?? 0}`), "base64url"), 8);
}
