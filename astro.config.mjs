import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const MIME = {
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".bin": "application/octet-stream",
};

// Dev-server middleware so `npm run dev` serves unkernel runtime + local/packed distros
// with COOP/COEP headers for SharedArrayBuffer & 4-vCPU SMP Workers.
function unkernelDevPlugin() {
  return {
    name: "omarchy-unkernel-dev",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
        res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

        const url = new URL(req.url || "/", "http://x");
        if (url.pathname === "/api/status" && req.method === "GET") {
          const info = (name) => {
            try {
              const st = statSync(join(process.cwd(), "gpu", name));
              return { exists: st.isFile(), size: st.size, mtimeMs: st.mtimeMs };
            } catch {
              return { exists: false };
            }
          };
          res.setHeader("Content-Type", MIME[".json"]);
          res.setHeader("Cache-Control", "no-store");
          return res.end(JSON.stringify({
            arch: info("arch.ext4"),
            omarchy: info("omarchy.img"),
            ready: info(".omarchy-ready").exists,
          }));
        }
        let file = null;
        if (url.pathname === "/disk/omarchy.img") {
          file = join(process.cwd(), "gpu/omarchy.img");
        } else if (url.pathname.startsWith("/unkernel/")) {
          const rel = normalize(url.pathname.slice("/unkernel/".length));
          if (!rel.startsWith("..")) file = join(process.cwd(), "gpu/pkg/package/dist", rel);
        } else if (url.pathname.startsWith("/distros/")) {
          const rel = normalize(url.pathname.slice("/distros/".length));
          if (!rel.startsWith("..")) {
            const packed = join(process.cwd(), "pages/distros", rel);
            if (existsSync(packed)) file = packed;
            else if (rel === "arch.ext4") file = join(process.cwd(), "gpu/arch.ext4");
          }
        }
        if (!file) return next();

        let st;
        try { st = statSync(file); } catch {}
        if (!st || !st.isFile()) return next();

        res.setHeader("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("ETag", `"${st.size}-${Math.floor(st.mtimeMs)}"`);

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
        return req.method === "HEAD" ? res.end() : createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig({
  output: "static",
  build: {
    format: "file",
    inlineStylesheets: "always",
    assetsPrefix: ".",
  },
  vite: {
    plugins: [tailwindcss(), unkernelDevPlugin()],
  },
});
