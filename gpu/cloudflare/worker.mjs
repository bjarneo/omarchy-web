// Serves Omarchy in a Tab from one R2 bucket.
//
// R2 layout:
//   site/<release>/...                     web app, Wasm runtime and disk manifest
//   distros/chunks/<digest16>/NNN.bin      EROFS disk chunks, shared by all releases
//
// SITE_RELEASE selects the live app release. gpu/deploy-cloudflare.sh sets it with
// `wrangler deploy --var`, after every object of that release is in R2.
//
// When REDIRECT_URL is set, the Worker serves no files. It sends every request to
// REDIRECT_URL, and /sw.js removes the old service worker and its Cache Storage.

const CHUNK_PATH = /^\/distros\/chunks\/[0-9a-f]{16}\/\d{3}\.bin$/;
const SAFE_PATH = /^(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\/?$/;

const ISOLATION = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};

const TYPES = {
  bin: "application/octet-stream",
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  ico: "image/x-icon",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain; charset=utf-8",
  wasm: "application/wasm",
  webp: "image/webp",
  woff2: "font/woff2",
};

const IMMUTABLE = "public, max-age=31536000, immutable";

function text(status, body, extra = {}) {
  return new Response(body + "\n", {
    status,
    headers: { "content-type": TYPES.txt, "cache-control": "no-store", ...ISOLATION, ...extra },
  });
}

// Maps a URL path to an R2 key and a cache policy. Returns null for paths that do not exist.
function resolve(path, release) {
  if (CHUNK_PATH.test(path)) return { key: path.slice(1), cache: IMMUTABLE };
  // SAFE_PATH rejects "..", "//", dotfiles, percent escapes and every other unexpected byte.
  if (!SAFE_PATH.test(path)) return null;
  if (path.endsWith("/")) path += "index.html";
  else if (!path.slice(path.lastIndexOf("/")).includes(".")) path += ".html";
  // Astro puts a content hash in every file name under /_astro/.
  const cache = path.startsWith("/_astro/") ? IMMUTABLE : "no-cache";
  return { key: `site/${release}${path}`, cache };
}

function headersFor(obj, key, cache) {
  const headers = new Headers(ISOLATION);
  obj.writeHttpMetadata(headers);
  const ext = key.slice(key.lastIndexOf(".") + 1);
  headers.set("content-type", TYPES[ext] ?? TYPES.bin);
  headers.set("cache-control", cache);
  headers.set("etag", obj.httpEtag);
  headers.set("last-modified", obj.uploaded.toUTCString());
  headers.set("accept-ranges", "bytes");
  return headers;
}

// Parses a single "bytes=" range into an R2 range. Returns undefined when the header
// is absent or malformed. The Worker then sends the whole object, as RFC 9110 allows.
function parseRange(value) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(value ?? "");
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  if (m[1] === "") return { suffix: Number(m[2]) };
  const offset = Number(m[1]);
  if (m[2] === "") return { offset };
  const last = Number(m[2]);
  return last < offset ? undefined : { offset, length: last - offset + 1 };
}

// Fits a parsed range to the object size as { offset, length }.
// Returns null when the range holds no byte of the object.
function fitRange(range, size) {
  if (range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return length > 0 ? { offset: size - length, length } : null;
  }
  if (range.offset >= size) return null;
  return { offset: range.offset, length: Math.min(range.length ?? size, size - range.offset) };
}

const unsatisfiable = (size) => text(416, "Range Not Satisfiable", { "content-range": `bytes */${size}` });

// Replaces the site's service worker. When a browser checks the old worker for updates,
// it installs this one, which deletes Cache Storage and unregisters itself.
// IndexedDB holds the visitor's VM changes and stays.
const CLEANUP_SW = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) await caches.delete(key);
    await self.registration.unregister();
  })());
});
`;

// The target site has no copy of the old paths, so every path goes to REDIRECT_URL itself.
// The short max-age lets a later deploy remove the redirect.
function redirect(request, target) {
  if (new URL(request.url).pathname === "/sw.js") {
    return new Response(CLEANUP_SW, {
      headers: { "content-type": TYPES.js, "cache-control": "no-store" },
    });
  }
  return new Response(null, {
    status: 301,
    headers: { location: target, "cache-control": "public, max-age=3600" },
  });
}

export default {
  async fetch(request, env) {
    if (env.REDIRECT_URL) return redirect(request, env.REDIRECT_URL);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return text(405, "Method Not Allowed", { allow: "GET, HEAD" });
    }
    if (!env.SITE_RELEASE) return text(503, "No release is deployed. Run gpu/deploy-cloudflare.sh.");

    const target = resolve(new URL(request.url).pathname, env.SITE_RELEASE);
    if (!target) return text(404, "Not Found");
    const { key, cache } = target;

    if (request.method === "HEAD") {
      const obj = await env.BUCKET.head(key);
      if (!obj) return text(404, "Not Found");
      const headers = headersFor(obj, key, cache);
      headers.set("content-length", String(obj.size));
      return new Response(null, { status: 200, headers });
    }

    const range = parseRange(request.headers.get("range"));
    let obj;
    try {
      obj = await env.BUCKET.get(key, { range, onlyIf: request.headers });
    } catch (err) {
      // Remote R2 throws when the range goes past the end of the object.
      // Fit the range to the object size and try one more time.
      if (!range) throw err;
      const head = await env.BUCKET.head(key);
      if (!head) return text(404, "Not Found");
      const fitted = fitRange(range, head.size);
      if (!fitted) return unsatisfiable(head.size);
      obj = await env.BUCKET.get(key, { range: fitted, onlyIf: request.headers });
    }
    if (!obj) return text(404, "Not Found");

    const headers = headersFor(obj, key, cache);

    // R2 returns the object without a body when an If-* precondition fails.
    if (!("body" in obj)) {
      const notModified = request.headers.has("if-none-match") || request.headers.has("if-modified-since");
      return new Response(null, { status: notModified ? 304 : 412, headers });
    }

    if (range) {
      // Local R2 returns the whole object for a range past the end. Remote R2 throws.
      // fitRange gives the same result for both.
      const fitted = fitRange(range, obj.size);
      if (!fitted) {
        await obj.body.cancel();
        return unsatisfiable(obj.size);
      }
      const end = fitted.offset + fitted.length - 1;
      headers.set("content-range", `bytes ${fitted.offset}-${end}/${obj.size}`);
      headers.set("content-length", String(fitted.length));
      return new Response(obj.body, { status: 206, headers });
    }

    headers.set("content-length", String(obj.size));
    return new Response(obj.body, { status: 200, headers });
  },
};
