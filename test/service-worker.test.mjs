import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

function worker(fetch, extra = {}) {
  const listeners = {};
  const self = {
    registration: { scope: "https://example.test/" },
    location: { origin: "https://example.test" },
    clients: { matchAll: async () => [] },
    addEventListener: (name, fn) => { listeners[name] = fn; },
  };
  const api = runInNewContext(`${source}\n({ serveChunkedDisk, streamNetworkRange, fetchWithAssetCache })`, {
    self, fetch, URL, Headers, Request, Response, ReadableStream, Uint8Array,
    AbortController, DOMException, setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimeout, ...extra,
  });
  return { ...api, listeners };
}

const manifest = { totalSize: 16, chunkSize: 8, chunks: ["000.bin", "001.bin"], etag: '"disk-test"' };
const diskRequest = (range, signal) => new Request("https://example.test/distros/omarchy.erofs", {
  headers: range ? { range } : {}, signal,
});

test("disk ranges join chunks without extra bytes", async () => {
  const api = worker(async (url, options) => {
    const offset = url.includes("001.bin") ? 8 : 0;
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(options.headers.Range).map(Number);
    return new Response(Uint8Array.from({ length: end - start + 1 }, (_, i) => offset + start + i), { status: 206 });
  });
  const response = await api.serveChunkedDisk(diskRequest("bytes=5-11"), manifest);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 5-11/16");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [5, 6, 7, 8, 9, 10, 11]);
});

test("disk ranges support servers that ignore Range", async () => {
  const api = worker(async () => new Response(Uint8Array.from({ length: 8 }, (_, i) => i)));
  const response = await api.serveChunkedDisk(diskRequest("bytes=2-4"), manifest);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [2, 3, 4]);
});

test("truncated chunk responses fail instead of returning corrupt disk bytes", async () => {
  const api = worker(async () => new Response(new Uint8Array(1), { status: 206 }));
  const response = await api.serveChunkedDisk(diskRequest("bytes=0-7"), manifest);
  await assert.rejects(response.arrayBuffer(), /length|short|truncated/i);
});

test("oversized chunk responses fail instead of returning extra disk bytes", async () => {
  const api = worker(async () => new Response(new Uint8Array(9), { status: 206 }));
  const response = await api.serveChunkedDisk(diskRequest("bytes=0-7"), manifest);
  await assert.rejects(response.arrayBuffer(), /length|exceed|large/i);
});

test("wrong chunk offsets fail instead of returning another disk range", async () => {
  const api = worker(async () => new Response(new Uint8Array(4), {
    status: 206, headers: { "content-range": "bytes 0-3/8" },
  }));
  const response = await api.serveChunkedDisk(diskRequest("bytes=4-7"), manifest);
  await assert.rejects(response.arrayBuffer(), /range/i);
});

test("disk streams pause network reads when the consumer pauses", async () => {
  let reads = 0;
  const api = worker(async () => new Response(new ReadableStream({
    pull(controller) {
      reads++;
      controller.enqueue(new Uint8Array(64 * 1024));
      if (reads === 32) controller.close();
    },
  }), { status: 206 }));
  const large = { ...manifest, totalSize: 2 * 1024 * 1024, chunkSize: 2 * 1024 * 1024, chunks: ["000.bin"] };
  const response = await api.serveChunkedDisk(diskRequest(), large);
  await setImmediate();
  assert.ok(reads < 16, `The unread response consumed ${reads} network blocks.`);
  await response.body.cancel();
});

test("cancelled disk streams abort network requests", async () => {
  let signal;
  const api = worker(async (_url, options) => {
    signal = options.signal;
    return new Response(new ReadableStream({ start() {} }), { status: 206 });
  });
  const response = await api.serveChunkedDisk(diskRequest("bytes=0-7"), manifest);
  await setImmediate();
  await response.body.cancel();
  assert.equal(signal?.aborted, true);
});

test("HEAD disk requests never fetch chunks", async () => {
  const api = worker(() => { throw new Error("Unexpected fetch"); });
  const response = await api.serveChunkedDisk(new Request(diskRequest(), { method: "HEAD" }), manifest);
  assert.equal(response.headers.get("content-length"), "16");
  assert.equal(await response.text(), "");
});

test("Wasm cache versions follow the runtime instead of the disk", async () => {
  const names = [];
  const api = worker(async (request) => {
    if (String(request).endsWith(".json")) return Response.json({ ...manifest, mode: "chunked", runtimeVersion: "new-runtime" });
    return new Response("new Wasm");
  }, {
    caches: { async open(name) { names.push(name); return { match: async () => null, put: async () => {} }; } },
  });
  const background = [];
  const response = await api.fetchWithAssetCache(new Request("https://example.test/unkernel/virgl.wasm"), true, (p) => background.push(p));
  await Promise.all(background);
  assert.equal(await response.text(), "new Wasm");
  assert.deepEqual(names, ["omarchy-assets-v1:new-runtime"]);
});

test("unversioned Wasm bypasses Cache Storage", async () => {
  const api = worker(async (request) => {
    if (String(request).endsWith(".json")) return Response.json({ ...manifest, mode: "chunked" });
    return new Response("current Wasm");
  }, { caches: { open() { throw new Error("An unversioned cache is unsafe"); } } });
  const response = await api.fetchWithAssetCache(new Request("https://example.test/unkernel/virgl.wasm"), true, () => {});
  assert.equal(await response.text(), "current Wasm");
});

function cacheStorage() {
  const entries = new Map();
  return {
    entries,
    keys: async () => [],
    open: async () => ({
      async match(key) {
        const bytes = entries.get(key);
        return bytes ? new Response(bytes) : undefined;
      },
      async put(key, response) { entries.set(key, new Uint8Array(await response.arrayBuffer())); },
    }),
  };
}

test("complete disk blocks persist before the response ends and avoid repeat downloads", async () => {
  let requests = 0;
  const caches = cacheStorage();
  const api = worker(async (_url, options) => {
    requests++;
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(options.headers.Range).map(Number);
    return new Response(new Uint8Array(end - start + 1).fill(9), { status: 206 });
  }, { caches });
  const large = { ...manifest, totalSize: 4 * 1024 * 1024, chunkSize: 4 * 1024 * 1024, chunks: ["000.bin"] };
  const first = await api.serveChunkedDisk(diskRequest(), large);
  assert.equal((await first.arrayBuffer()).byteLength, large.totalSize);
  assert.equal(caches.entries.size, 1);
  const second = await api.serveChunkedDisk(diskRequest(), large);
  assert.ok(new Uint8Array(await second.arrayBuffer()).every((byte) => byte === 9));
  assert.equal(requests, 1);
});
