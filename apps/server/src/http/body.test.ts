// Bodies as routes read them (body.ts): JSON that cannot set a prototype, as Fastify's secure-json-parse refused it.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { HttpError } from "../http.ts";
import { parseJson, readBody } from "./body.ts";

const refused = (text: string, message: RegExp) => assert.throws(() => parseJson(text), (e: unknown) => e instanceof HttpError && e.status === 400 && message.test(e.message), text);

test("JSON with __proto__ or constructor.prototype, at any depth, is a 400; the rest parses as it is", () => {
  for (const text of ['{"__proto__":{"admin":true}}', '{"a":[{"__proto__":{}}]}', '{"constructor":{"prototype":{"admin":true}}}', '{"x":{"constructor":{"prototype":1}}}'])
    refused(text, /forbidden prototype property/);
  refused("{nope", /not valid JSON/);
  assert.deepEqual(parseJson('{"constructor":"a name","proto":1,"list":[1,{"b":null}]}'), { constructor: "a name", proto: 1, list: [1, { b: null }] });
  assert.equal(({} as { admin?: boolean }).admin, undefined, "no prototype was touched");
});

test("a body the client cuts off is a 400 the log calls refused, not a server error", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("{\"a\":"));
      c.error(new DOMException("The connection was closed."));
    },
  });
  const req = new Request("http://x/", { method: "POST", body, headers: { "content-type": "application/json" } });
  await assert.rejects(readBody(req, { kind: "json", limit: 1024 }), (e: unknown) => e instanceof HttpError && e.status === 400 && e.error === "aborted");
});
