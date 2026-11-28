// Serves the Omarchy-in-a-tab web app on http://127.0.0.1:8640/ with:
// - Cross-origin isolation (COOP/COEP) for SMP Web Workers & SharedArrayBuffer
// - HTTP Range requests for lazy streaming of arch.ext4 and omarchy.img
// - /api/status (disk readiness) and /log + /shot debug endpoints
import { createServer } from "node:http";
import { createReadStream, mkdirSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL(".", import.meta.url));
const PAGES_MODE = process.env.PAGES === "1" || process.argv.includes("--pages");
const ROOT_DIR = join(DIR, "..");
const PAGES_DIR = join(ROOT_DIR, "pages");
const DIST_DIR = join(ROOT_DIR, "dist");
const PORT = Number(process.env.PORT ?? (PAGES_MODE ? 8641 : 8640));
const HOST = process.env.HOST ?? "127.0.0.1";
const ROUTES = PAGES_MODE
  ? [["/", PAGES_DIR]]
  : [
      ["/unkernel/", join(DIR, "pkg/package/dist/")],
      ["/disk/", DIR],
      ["/distros/", DIR],
      ["/", DIST_DIR],
    ];
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".bin": "application/octet-stream",
};
mkdirSync(join(DIR, "debug"), { recursive: true });

function resolve(path) {
  for (const [prefix, root] of ROUTES) {
    if (!path.startsWith(prefix)) continue;
    const rel = normalize(path.slice(prefix.length) || "index.html");
    if (rel.startsWith("..")) return null;
    if (!PAGES_MODE && prefix === "/disk/" && rel !== "omarchy.img") return null;
    if (!PAGES_MODE && prefix === "/distros/" && rel !== "arch.ext4") return null;
    return join(root, rel);
  }
  return null;
}

function fileInfo(p) {
  try {
    const st = statSync(p);
    return st.isFile() ? { exists: true, size: st.size, mtimeMs: st.mtimeMs } : { exists: false };
  } catch {
    return { exists: false };
  }
}

createServer((req, res) => {
  // In --pages mode, omit COOP/COEP headers to simulate GitHub Pages exactly (sw.js injects them).
  if (!PAGES_MODE) {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  }
  const url = new URL(req.url, "http://x");

  if (!PAGES_MODE && req.method === "GET" && url.pathname === "/api/status") {
    const body = JSON.stringify({
      arch: fileInfo(join(DIR, "arch.ext4")),
      omarchy: fileInfo(join(DIR, "omarchy.img")),
      ready: fileInfo(join(DIR, ".omarchy-ready")).exists,
    });
    res.setHeader("Content-Type", TYPES[".json"]);
    res.setHeader("Cache-Control", "no-store");
    return res.end(body);
  }

  if (req.method === "POST" && (url.pathname === "/log" || url.pathname === "/shot")) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (url.pathname === "/log") appendFileSync(join(DIR, "debug/page.log"), body + "\n");
      else {
        const name = (url.searchParams.get("name") || "shot.png").replace(/[^a-zA-Z0-9._-]/g, "");
        writeFileSync(join(DIR, "debug", name || "shot.png"), body);
      }
      res.end("ok");
    });
    return;
  }

  const file = resolve(url.pathname);
  let st;
  try { st = file && statSync(file); } catch {}
  if (!st || !st.isFile()) { res.statusCode = 404; return res.end("not found"); }

  res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", `"${st.size}-${st.mtimeMs}"`);
  const ext = extname(file);
  res.setHeader("Cache-Control",
    ext === ".woff2" ? "public, max-age=31536000, immutable"
    : (PAGES_MODE && ext === ".bin" ? "public, max-age=600" : "no-cache"));

  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  if (m) {
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) {
      res.statusCode = 416;
      res.setHeader("Content-Range", `bytes */${st.size}`);
      return res.end();
    }
    res.statusCode = 206;
    res.setHeader("Content-Range", `bytes ${start}-${end}/${st.size}`);
    res.setHeader("Content-Length", end - start + 1);
    return req.method === "HEAD" ? res.end() : createReadStream(file, { start, end }).pipe(res);
  }
  res.setHeader("Content-Length", st.size);
  req.method === "HEAD" ? res.end() : createReadStream(file).pipe(res);
}).listen(PORT, HOST, () => console.log(`Omarchy in a tab: http://${HOST}:${PORT}/`));
