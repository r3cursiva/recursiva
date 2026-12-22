import { expect, test } from "bun:test";
import { isDemo } from "./demo.ts";

test("a server that is not the demo keeps its email sign-in, though it answers the address with its page and 200", async () => {
  expect(
    await isDemo(
      new Response("<!doctype html><html></html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    ),
  ).toBe(false);
  expect(await isDemo(new Response(null, { status: 404 }))).toBe(false);
  expect(await isDemo(Response.json({ error: "not_found" }, { status: 404 }))).toBe(false);
  expect(await isDemo(Response.json({}))).toBe(false);
});

test("the demo names its workspace", async () => {
  expect(await isDemo(Response.json({ workspace: "lumen" }))).toBe(true);
});
