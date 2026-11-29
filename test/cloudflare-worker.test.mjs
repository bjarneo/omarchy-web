import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../gpu/cloudflare/worker.mjs";

function bucket() {
  const bytes = Uint8Array.from({ length: 16 }, (_, i) => i);
  const object = {
    size: bytes.length,
    httpEtag: '"test"', uploaded: new Date(0), writeHttpMetadata() {},
  };
  return {
    head: async () => object,
    async get(_key, { range, onlyIf }) {
      if (onlyIf.get("if-none-match") === object.httpEtag) return object;
      let data = bytes;
      if (range) {
        const start = range.suffix === undefined ? range.offset : Math.max(0, bytes.length - range.suffix);
        const end = range.suffix === undefined ? Math.min(bytes.length, start + (range.length ?? bytes.length)) : bytes.length;
        if (start >= bytes.length) throw new Error("Range outside object");
        data = bytes.slice(start, end);
      }
      return { ...object, body: new Response(data).body };
    },
  };
}

const serve = (options = {}, env = {}) => worker.fetch(new Request("https://example.test/unkernel/unkernel.wasm", options), {
  SITE_RELEASE: "test", BUCKET: bucket(), ...env,
});

test("Cloudflare responses include isolation headers and the complete body", async () => {
  const response = await serve();
  assert.equal(response.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(response.headers.get("content-type"), "application/wasm");
  assert.equal((await response.arrayBuffer()).byteLength, 16);
});

for (const [range, expected] of [["bytes=4-7", [4, 5, 6, 7]], ["bytes=12-", [12, 13, 14, 15]], ["bytes=-2", [14, 15]], ["bytes=14-99", [14, 15]]]) {
  test(`Cloudflare serves ${range}`, async () => {
    const response = await serve({ headers: { range } });
    assert.equal(response.status, 206);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], expected);
  });
}

test("Cloudflare rejects ranges outside the object", async () => {
  const response = await serve({ headers: { range: "bytes=20-30" } });
  assert.equal(response.status, 416);
  assert.equal(response.headers.get("content-range"), "bytes */16");
});

test("Cloudflare conditional requests return 304 without a body", async () => {
  const response = await serve({ headers: { "if-none-match": '"test"' } });
  assert.equal(response.status, 304);
  assert.equal(await response.text(), "");
});

test("Cloudflare HEAD requests include the object length without a body", async () => {
  const response = await serve({ method: "HEAD" });
  assert.equal(response.headers.get("content-length"), "16");
  assert.equal(await response.text(), "");
});

test("Cloudflare rejects unsupported methods", async () => {
  assert.equal((await serve({ method: "POST" })).status, 405);
});
