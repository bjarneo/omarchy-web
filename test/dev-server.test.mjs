import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import config from "../astro.config.mjs";

let server;
let base;
before(async () => {
  const plugin = config.vite.plugins.flat().find((item) => item.name === "omarchy-unkernel-dev");
  let middleware;
  plugin.configureServer({ middlewares: { use(fn) { middleware = fn; } } });
  server = createServer((req, res) => middleware(req, res, () => {
    res.statusCode = 404;
    res.end();
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

test("the Astro dev server exposes disk status without a separate server", async () => {
  const response = await fetch(`${base}/api/status`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const status = await response.json();
  assert.equal(typeof status.arch.exists, "boolean");
  assert.equal(typeof status.omarchy.exists, "boolean");
  assert.equal(typeof status.ready, "boolean");
});

test("the Astro dev server serves runtime byte ranges", async () => {
  const response = await fetch(`${base}/unkernel/web.mjs`, { headers: { Range: "bytes=0-31" } });
  assert.equal(response.status, 206);
  assert.equal((await response.arrayBuffer()).byteLength, 32);
});

test("the Astro dev server rejects unsatisfiable ranges", async () => {
  const response = await fetch(`${base}/unkernel/web.mjs`, { headers: { Range: "bytes=999999999-" } });
  assert.equal(response.status, 416);
  assert.match(response.headers.get("content-range"), /^bytes \*\/\d+$/);
});
