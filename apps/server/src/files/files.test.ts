import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Fetch } from "@rsva/protocol";
import {
  addMember,
  asToken,
  asUser,
  fetchAs,
  importFixture,
  issueWithRefs,
  rejection,
  startServer,
  type Fixture,
} from "../test/helpers.ts";
import { dispositionName } from "./routes.ts";
import { fileType, imageSize, sniffImage } from "./sniff.ts";
import { avif, gif, jpeg, png, u24le, webp } from "../test/images.ts";
import { BlobError, blobStoreFromEnv, DiskBlobStore } from "./store.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let dir: string;
let ws: Fixture;
let other: Fixture;
let owner: Fetch;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rsva-files-"));
  [server, ws, other] = await Promise.all([
    startServer({ blobs: new DiskBlobStore(dir) }),
    importFixture(),
    importFixture(),
  ]);
  owner = fetchAs(await asUser(ws.ownerId));
});
afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const PNG = png(64, 64, "rest of a png");
const fileUrl = (slug: string, hash: string) => `${server.url}/files/${slug}/${hash}`;
const put = (f: Fetch, slug: string, body: Buffer, type = "application/octet-stream", hash = sha(body)) =>
  f(fileUrl(slug, hash), { method: "PUT", body, headers: { "content-type": type } });

test("upload, then read: the bytes back, cached forever, an image inline", async () => {
  const h = sha(PNG);
  expect((await owner(fileUrl(ws.slug, h), { method: "HEAD" })).status, "nothing yet").toBe(404);
  const up = await put(owner, ws.slug, PNG, "image/png");
  expect(up.status, await up.clone().text()).toBe(201);
  expect(await up.json()).toStrictEqual({ ok: true, sha256: h, size: PNG.length, mime: "image/png" });

  const head = await owner(fileUrl(ws.slug, h), { method: "HEAD" });
  expect(head.status).toBe(200);
  const r = await owner(fileUrl(ws.slug, h));
  expect(r.status).toBe(200);
  expect(Buffer.from(await r.arrayBuffer())).toStrictEqual(PNG);
  expect(r.headers.get("content-type")).toBe("image/png");
  expect(r.headers.get("content-disposition")!).toMatch(/^inline;/);
  expect(r.headers.get("cache-control")!).toMatch(/immutable/);
  expect(r.headers.get("content-security-policy")!).toMatch(/^sandbox;/);
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await owner(fileUrl(ws.slug, h), { headers: { "if-none-match": `"${h}"` } })).status).toBe(304);

  const part = await owner(fileUrl(ws.slug, h), { headers: { range: "bytes=1-3" } });
  expect(part.status).toBe(206);
  expect(Buffer.from(await part.arrayBuffer())).toStrictEqual(PNG.subarray(1, 4));
  expect(part.headers.get("content-range")).toBe(`bytes 1-3/${PNG.length}`);
  expect((await owner(fileUrl(ws.slug, h), { headers: { range: "bytes=99-" } })).status).toBe(416);
});

test("bytes go out from the disk with their length; a file lost from the disk is a 500, not a cut connection (RSVA-654)", async () => {
  const body = Buffer.from("bytes with a length");
  const h = sha(body);
  expect((await put(owner, ws.slug, body)).status).toBe(201);
  const whole = await owner(fileUrl(ws.slug, h));
  expect(whole.headers.get("content-length")).toBe(String(body.length));
  expect(whole.headers.get("transfer-encoding")).toBe(null);
  expect(Buffer.from(await whole.arrayBuffer())).toStrictEqual(body);
  const part = await owner(fileUrl(ws.slug, h), { headers: { range: "bytes=-6" } });
  expect(part.headers.get("content-length")).toBe("6");
  expect(Buffer.from(await part.arrayBuffer()).toString()).toBe("length");

  await rm(join(dir, ws.workspaceId, h.slice(0, 2), h));
  const lost = await owner(fileUrl(ws.slug, h));
  expect(lost.status).toBe(500);
  expect(((await lost.json()) as { error: string }).error).toBe("internal");
});

test("a second upload of the same file sends nothing: HEAD says it is there, PUT answers 200", async () => {
  const body = Buffer.from("same bytes twice");
  expect((await put(owner, ws.slug, body)).status).toBe(201);
  expect((await owner(fileUrl(ws.slug, sha(body)), { method: "HEAD" })).status).toBe(200);
  expect((await put(owner, ws.slug, body)).status).toBe(200);
});

test("bytes that do not hash to the address are refused and not kept", async () => {
  const r = await put(owner, ws.slug, Buffer.from("these bytes"), "text/plain", sha(Buffer.from("other bytes")));
  expect(r.status).toBe(400);
  expect(((await r.json()) as { error: string }).error).toBe("hash_mismatch");
  expect((await owner(fileUrl(ws.slug, sha(Buffer.from("other bytes"))), { method: "HEAD" })).status).toBe(404);
});

test("only members: another workspace's member and a signed-out request get 404, a read-only token cannot upload", async () => {
  const body = Buffer.from("members only");
  await put(owner, ws.slug, body);
  const stranger = fetchAs(await asUser(other.ownerId));
  expect((await stranger(fileUrl(ws.slug, sha(body)))).status).toBe(404);
  expect((await fetch(fileUrl(ws.slug, sha(body)))).status).toBe(404);
  // Dedupe stays inside a workspace: the other workspace does not see the file, and uploads its own copy.
  expect((await stranger(fileUrl(other.slug, sha(body)), { method: "HEAD" })).status).toBe(404);
  expect((await put(stranger, other.slug, body)).status).toBe(201);
  expect((await put(fetch, ws.slug, Buffer.from("anon"))).status).toBe(404);

  const reader = fetchAs(await asToken(ws.workspaceId, ws.agentId, "read"));
  expect((await reader(fileUrl(ws.slug, sha(body)))).status).toBe(200);
  expect((await put(reader, ws.slug, Buffer.from("from a read token"))).status).toBe(403);
  const guest = await addMember(ws.workspaceId, "guest");
  expect((await fetchAs(await asUser(guest.id))(fileUrl(ws.slug, sha(body)))).status).toBe(404);
});

test("HTML and SVG download and do not run; a fake PNG is not an image", async () => {
  const html = Buffer.from("<script>alert(1)</script>");
  await put(owner, ws.slug, html, "text/html");
  const r = await owner(`${fileUrl(ws.slug, sha(html))}?name=${encodeURIComponent("page.html")}`);
  expect(r.headers.get("content-type")).toBe("application/octet-stream");
  expect(r.headers.get("content-disposition")!).toMatch(/^attachment; filename="page.html"/);
  expect(r.headers.get("content-security-policy")!).toMatch(/^sandbox;/);

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
  await put(owner, ws.slug, svg, "image/svg+xml");
  const s = await owner(fileUrl(ws.slug, sha(svg)));
  expect(s.headers.get("content-type")).toBe("application/octet-stream");
  expect(s.headers.get("content-disposition")!).toMatch(/^attachment;/);

  const fake = Buffer.from("<html>not a png</html>");
  const up = await put(owner, ws.slug, fake, "image/png");
  expect(((await up.json()) as { mime: string }).mime).toBe("application/octet-stream");
});

test("nothing uploaded is served as a type a browser runs or applies: scripts and styles come back as downloads (RSVA-610)", async () => {
  for (const type of [
    "text/javascript",
    "application/javascript",
    "text/css",
    "application/wasm",
    "application/x-ecmascript",
  ]) {
    const body = Buffer.from(`/* ${type} */ fetch("/sync")`);
    const up = await put(owner, ws.slug, body, type);
    expect(up.status).toBe(201);
    for (const method of ["GET", "HEAD"]) {
      const r = await owner(fileUrl(ws.slug, sha(body)), { method });
      expect(r.headers.get("content-type"), `${type} ${method}`).toBe("application/octet-stream");
      expect(r.headers.get("content-disposition")!).toMatch(/^attachment;/);
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("content-security-policy")!).toMatch(/^sandbox;/);
    }
  }
  // The declared type stays as the file's name for it, for the list of files and the agent API.
  const pdf = Buffer.from("%PDF-1.7 kept");
  expect(((await (await put(owner, ws.slug, pdf, "application/pdf")).json()) as { mime: string }).mime).toBe(
    "application/pdf",
  );
  expect((await owner(fileUrl(ws.slug, sha(pdf)))).headers.get("content-type")).toBe("application/octet-stream");
});

test("an image that says it has too many pixels is stored as a download, one that fits stays inline (RSVA-604)", async () => {
  const cases: [string, Buffer, string][] = [
    ["PNG bomb, 30000 × 30000", png(30000, 30000), "application/octet-stream"],
    [
      "WebP bomb, 16383 × 16383",
      webp("VP8X", Buffer.concat([Buffer.alloc(4), u24le(16382), u24le(16382)])),
      "application/octet-stream",
    ],
    ["JPEG bomb, 65535 × 65535", jpeg(65535, 65535), "application/octet-stream"],
    ["GIF bomb, 65535 × 65535", gif(65535, 65535), "application/octet-stream"],
    ["no size to read", Buffer.concat([png(1, 1).subarray(0, 20)]), "application/octet-stream"],
    ["8K screen, 7680 × 4320", png(7680, 4320), "image/png"],
    ["full-page screenshot, 1440 × 60000", png(1440, 60000), "image/png"],
    [
      "50 MP phone photo, 8160 × 6120",
      jpeg(
        8160,
        6120,
        Buffer.concat(
          Array.from({ length: 5 }, () => Buffer.concat([Buffer.from([0xff, 0xe1, 0xea, 0x62]), Buffer.alloc(60_000)])),
        ),
      ),
      "image/jpeg",
    ],
    ["GIF, 800 × 600", gif(800, 600), "image/gif"],
    [
      "animated-style GIF with an extension block and a local colour table",
      gif(800, 600, [10, 10, 500, 400], true),
      "image/gif",
    ],
    [
      "GIF with a 1 × 1 screen and a 65535 × 65535 first frame",
      gif(1, 1, [0, 0, 65535, 65535]),
      "application/octet-stream",
    ],
    ["GIF with a frame pushed out by its offset", gif(100, 100, [60000, 60000, 100, 100]), "application/octet-stream"],
    ["GIF cut off before any frame", gif(800, 600).subarray(0, 14), "application/octet-stream"],
    ["AVIF, 4000 × 3000", avif([4000, 3000]), "image/avif"],
    ["AVIF with a thumbnail and tiles before the canvas", avif([160, 120], [512, 512], [8000, 6000]), "image/avif"],
    ["AVIF bomb, 30000 × 30000", avif([30000, 30000]), "application/octet-stream"],
    ["AVIF bomb behind a small first ispe", avif([160, 120], [30000, 30000]), "application/octet-stream"],
    ["AVIF with no ispe", avif(), "application/octet-stream"],
  ];
  for (const [name, body, mime] of cases) {
    const salted = Buffer.concat([body, Buffer.from(name)]);
    const up = await put(owner, ws.slug, salted, "image/png");
    expect(((await up.json()) as { mime: string }).mime, name).toBe(mime);
    const r = await owner(fileUrl(ws.slug, sha(salted)));
    expect(r.headers.get("content-type"), name).toBe(mime);
    expect(r.headers.get("content-disposition")!, name).toMatch(
      mime === "application/octet-stream" ? /^attachment;/ : /^inline;/,
    );
  }
});

test("size: a file over the limit is refused from its Content-Length, before its bytes", async () => {
  const { request } = await import("node:http");
  const headers = { ...(await asUser(ws.ownerId)), "content-length": String(26 * 2 ** 20) };
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(fileUrl(ws.slug, "a".repeat(64)), { method: "PUT", headers }, (res) => {
      resolve(res.statusCode!);
      // The body never comes: left open, this connection holds the server's close for over a minute (PLNR-158).
      req.destroy();
    });
    req.on("error", reject);
    req.write(Buffer.alloc(1024)); // a start of the body; the answer comes without the rest
  });
  expect(status).toBe(413);
});

test("a file on an issue: through the sync pipeline and the agent API, by its hash; its bytes must be uploaded first", async () => {
  const body = Buffer.from("%PDF-1.7 a report");
  const h = sha(body);
  const { issue, project } = await issueWithRefs(ws.workspaceId);
  const agent = fetchAs({ ...(await asToken(ws.workspaceId, ws.agentId)), "content-type": "application/json" });
  const api = (p: string) => `${server.url}/api/v1/workspaces/${ws.slug}/issues/${project.key}-${issue.number}${p}`;

  const early = await agent(api("/files"), { method: "POST", body: JSON.stringify({ sha256: h, name: "report.pdf" }) });
  expect(early.status).toBe(400);
  expect(((await early.json()) as { error: string }).error).toBe("bad_ref");

  expect((await put(agent, ws.slug, body, "application/pdf")).status).toBe(201);
  const made = await agent(api("/files"), { method: "POST", body: JSON.stringify({ sha256: h, name: "report.pdf" }) });
  expect(made.status, await made.clone().text()).toBe(201);
  const { id } = (await made.json()) as { id: string };
  const view = (await (await agent(api(""))).json()) as {
    files: { id: string; name: string; size: number; mime: string; url: string }[];
    links: unknown[];
  };
  expect(view.files.map(({ id, name, size, mime, url }) => ({ id, name, size, mime, url }))).toStrictEqual([
    { id, name: "report.pdf", size: body.length, mime: "application/pdf", url: `/files/${ws.slug}/${h}` },
  ]);
  expect(!view.links.some((l) => (l as { id: string }).id === id), "files are not links").toBeTruthy();

  expect((await agent(api(`/links/${id}`), { method: "DELETE" })).status, "not a link").toBe(404);
  expect((await agent(api(`/files/${id}`), { method: "DELETE" })).status).toBe(200);
  const after = (await (await agent(api(""))).json()) as { files: unknown[] };
  expect(after.files.length).toBe(0);
  // The bytes stay: an image in a description may still show them.
  expect((await agent(fileUrl(ws.slug, h), { method: "HEAD" })).status).toBe(200);
});

test("sniffing: images by their first bytes only", () => {
  expect(sniffImage(PNG)).toBe("image/png");
  expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
  expect(sniffImage(Buffer.from("GIF89a...."))).toBe("image/gif");
  expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
  expect(sniffImage(Buffer.from("<svg"))).toBe(null);
  expect(fileType(Buffer.from("x"), "Application/PDF; charset=x")).toBe("application/pdf");
  expect(fileType(Buffer.from("x"), "image/jpeg")).toBe("application/octet-stream");
  expect(fileType(Buffer.from("x"), "not a type")).toBe("application/octet-stream");
});

test("download names: ASCII fallback and the UTF-8 name, no quotes or path", () => {
  expect(dispositionName('a"b;/c.txt')).toBe(`filename="a_b_c.txt"; filename*=UTF-8''a%22b%3Bc.txt`);
  expect(dispositionName("отчёт.pdf")).toBe(
    `filename="_____.pdf"; filename*=UTF-8''${encodeURIComponent("отчёт.pdf")}`,
  );
  expect(dispositionName("")).toBe(`filename="file"; filename*=UTF-8''file`);
});

test("the disk store keeps nothing of a refused upload, and says why as a BlobError", async () => {
  const s = new DiskBlobStore(dir);
  // A BlobError still, after the write: the routes answer 413 for it and 500 for anything else.
  expect(await rejection(s.put("x", sha(Buffer.from("big")), new Blob([Buffer.from("big")]).stream(), 2))).toSatisfy(
    (e) => e instanceof BlobError && e.code === "too_large" && /at most 2 bytes/.test(e.message),
  );
  expect(await s.has("x", sha(Buffer.from("big")))).toBe(false);
});

test("imageSize reads PNG, JPEG and the three kinds of WebP from their headers", () => {
  expect(imageSize(png(256, 128))).toStrictEqual({ width: 256, height: 128 });
  expect(imageSize(jpeg(640, 480))).toStrictEqual({ width: 640, height: 480 });
  // Lossy: a frame tag, the start code, then 14-bit sizes.
  expect(imageSize(webp("VP8 ", Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, 0, 1, 0x80, 0])))).toStrictEqual({
    width: 256,
    height: 128,
  });
  // Lossless: the signature, then width-1 and height-1 in 14 bits each.
  const bits = 255 | (127 << 14);
  expect(
    imageSize(
      webp(
        "VP8L",
        Buffer.from([0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, bits >>> 24, 0, 0, 0, 0, 0]),
      ),
    ),
  ).toStrictEqual({ width: 256, height: 128 });
  // Extended: flags, then width-1 and height-1 in 24 bits each; a bomb is just as short.
  expect(imageSize(webp("VP8X", Buffer.concat([Buffer.alloc(4), u24le(16382), u24le(16382)])))).toStrictEqual({
    width: 16383,
    height: 16383,
  });
  expect(imageSize(gif(800, 600))).toStrictEqual({ width: 800, height: 600 });
  expect(imageSize(gif(1, 1, [0, 0, 640, 480], true))).toStrictEqual({ width: 640, height: 480 });
  expect(imageSize(avif([160, 120], [4000, 3000], [512, 512]))).toStrictEqual({ width: 4000, height: 3000 });
  // An image sequence (brand avis, major or compatible) plays its track, whose size no ispe states: no size, a download.
  for (const at of [8, 20]) {
    const sequence = avif([160, 120]);
    sequence.write("avis", at, "latin1");
    expect(imageSize(sequence)).toBe(null);
    expect(fileType(sequence, "image/avif")).toBe("application/octet-stream");
  }
  expect(imageSize(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBe(null);
  expect(imageSize(png(1, 1).subarray(0, 20))).toBe(null);
  expect(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3]))).toBe(null);
  // The JPEG walk refuses what a decoder would read differently: a marker without a length shifting it onto a fake SOF
  // inside an APP segment (the security review's file: 16 × 16 here, 4096 × 4096 to libjpeg), a second SOF, no scan.
  const fakeSof = Buffer.concat([Buffer.from([0xff, 0xc0, 0, 19, 8, 0, 16, 0, 16]), Buffer.alloc(12)]);
  const app12 = Buffer.concat([Buffer.from([0xff, 0xec, 0, 2 + fakeSof.length + 4]), Buffer.alloc(4), fakeSof]);
  expect(imageSize(jpeg(4096, 4096, Buffer.concat([Buffer.from([0xff, 0xd0]), app12])))).toBe(null);
  expect(imageSize(jpeg(4096, 4096, app12))).toStrictEqual({ width: 4096, height: 4096 });
  expect(imageSize(jpeg(64, 64, fakeSof))).toBe(null);
  expect(imageSize(jpeg(64, 64).subarray(0, 40))).toBe(null);
  expect(imageSize(jpeg(64, 0))).toBe(null);
});

test("without RSVA_FILES_DIR the files go to .data/files of the repository, also when the server runs in apps/server", () => {
  const repo = join(import.meta.dirname, "../../../..");
  const store = blobStoreFromEnv({}, join(repo, "apps/server"));
  if (!(store instanceof DiskBlobStore)) expect.unreachable();
  expect(store.root).toBe(join(repo, ".data/files"));
  expect((blobStoreFromEnv({ RSVA_FILES_DIR: "/srv/files" }) as DiskBlobStore).root).toBe("/srv/files");
});
