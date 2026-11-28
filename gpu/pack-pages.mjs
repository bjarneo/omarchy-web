#!/usr/bin/env node
// Flattens gpu/arch.ext4 + gpu/omarchy.img into a single zstd-compressed EROFS
// image (omarchy.erofs), splits it into <=45 MiB static chunks for GitHub Pages,
// and assembles a self-contained ./pages/ static site ready for gh-pages deploy.
import { createHash } from "node:crypto";
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createKernel, nodeFs } from "./pkg/package/dist/node.mjs";

const GPU_DIR = new URL(".", import.meta.url).pathname;
const ROOT_DIR = join(GPU_DIR, "..");
const PAGES_DIR = join(ROOT_DIR, "pages");
const OUT_DIR = join(GPU_DIR, "cache", "erofs-out");
const EROFS_PATH = join(OUT_DIR, "omarchy.erofs");
const CHUNK_SIZE = 45 * 1024 * 1024; // 45 MiB (< GitHub's 50 MiB warn / 100 MiB hard limit)

mkdirSync(OUT_DIR, { recursive: true });

if (!existsSync(EROFS_PATH) || process.env.REPACK === "1") {
  rmSync(EROFS_PATH, { force: true });
  console.log("[pack] Booting guest to pack merged Arch + Omarchy rootfs into zstd EROFS...");
  const vm = await createKernel({
    worker: true,
    cpus: 4,
    memoryMiB: 3072,
    distro: join(GPU_DIR, "arch.ext4"),
    disks: [{ kind: "file", path: join(GPU_DIR, "omarchy.img") }],
    net: { kind: "net", backend: { kind: "direct" }, hostLoopback: true },
    mounts: {
      "/mnt/out": { fs: nodeFs(OUT_DIR), readOnly: false, timeout: 120000 },
    },
    log: (m) => console.log(`[host] ${m}`),
  });

  const packScript = `
set -euo pipefail
if ! command -v mkfs.erofs >/dev/null 2>&1; then
  pacman -Sy --noconfirm --needed erofs-utils
fi
mkdir -p /mnt/rootbind
mount --bind / /mnt/rootbind
# Ensure unkernel distro metadata lives at root of flattened image
printf 'omarchy\\n' > /mnt/rootbind/usr/lib/kw-distro
printf 'omarchy-4.5-erofs\\n' > /mnt/rootbind/usr/lib/kw-image
# Strip caches/logs/tmp before packing
rm -rf /mnt/rootbind/var/cache/pacman/pkg/* /mnt/rootbind/var/log/journal/* /mnt/rootbind/tmp/* /mnt/rootbind/root/setup.log 2>/dev/null || true
echo "[guest] Running mkfs.erofs (zstd, level 9)..."
# Non-recursive bind mount leaves /proc, /sys, /dev, /run, /tmp, /data, /mnt as empty
# mountpoint directories so unkernel's /init can mount --move onto them!
mkfs.erofs -zzstd,9 -L kwroot /mnt/out/omarchy.erofs /mnt/rootbind
umount /mnt/rootbind
rmdir /mnt/rootbind
ls -lh /mnt/out/omarchy.erofs
`;

  try {
    const proc = await vm.spawn("/bin/bash", ["-c", packScript], { user: "root", pty: false, timeout: 180000 });
    const pipe = async (stream, dst) => {
      const r = stream.getReader();
      while (true) {
        const { value, done } = await r.read();
        if (done) break;
        dst.write(value);
      }
    };
    await Promise.all([pipe(proc.stdout, process.stdout), pipe(proc.stderr, process.stderr)]);
    const end = await proc.ended;
    if (end.type !== "exit" || end.code !== 0) {
      throw new Error(`mkfs.erofs failed: ${JSON.stringify(end)}`);
    }
    await vm.exec("/usr/bin/sync", [], { user: "root" });
    vm.exec("/usr/bin/systemctl", ["poweroff"], { user: "root" }).catch(() => {});
    await vm.exited;
  } finally {
    await vm.stop({ code: 0, reason: "pack done" }).catch(() => {});
  }
}

const totalSize = statSync(EROFS_PATH).size;
console.log(`[pack] omarchy.erofs size: ${(totalSize / (1024 * 1024)).toFixed(1)} MiB (${totalSize} bytes)`);
if (totalSize > 950 * 1024 * 1024) {
  console.warn(`[pack] WARNING: ${(totalSize / (1024 * 1024)).toFixed(1)} MiB is close to GitHub Pages' 1 GB site cap!`);
}

// Assemble ./pages/ static bundle
rmSync(PAGES_DIR, { recursive: true, force: true });
mkdirSync(join(PAGES_DIR, "distros", "chunks"), { recursive: true });
mkdirSync(join(PAGES_DIR, "unkernel"), { recursive: true });

// Copy web frontend (excluding local dev symlinks)
for (const entry of ["index.html", "how-it-works.html", "style.css", "main.js", "sw.js", "assets", "fonts"]) {
  cpSync(join(GPU_DIR, "web", entry), join(PAGES_DIR, entry), { recursive: true });
}
// Copy unkernel web runtime + wasm binaries
for (const entry of ["web.mjs", "unkernel.wasm", "virgl.mjs", "virgl.wasm", "kwvk-naga.wasm", "_chunks"]) {
  const src = join(GPU_DIR, "pkg/package/dist", entry);
  if (existsSync(src)) cpSync(src, join(PAGES_DIR, "unkernel", entry), { recursive: true });
}
writeFileSync(join(PAGES_DIR, ".nojekyll"), "");

// Split omarchy.erofs into <=45 MiB chunks and compute ETag hash
const chunks = [];
const hash = createHash("sha256");
const numChunks = Math.ceil(totalSize / CHUNK_SIZE);
for (let i = 0; i < numChunks; i++) {
  const start = i * CHUNK_SIZE;
  const end = Math.min(totalSize - 1, start + CHUNK_SIZE - 1);
  const name = `chunks/${String(i).padStart(3, "0")}.bin`;
  const dstPath = join(PAGES_DIR, "distros", name);
  await new Promise((resolve, reject) => {
    const r = createReadStream(EROFS_PATH, { start, end });
    const w = createWriteStream(dstPath);
    r.on("data", (d) => hash.update(d));
    r.on("error", reject);
    w.on("error", reject);
    w.on("finish", resolve);
    r.pipe(w);
  });
  chunks.push(name);
  console.log(`[pack] wrote ${name} (${((end - start + 1) / (1024 * 1024)).toFixed(1)} MiB)`);
}

const digest = hash.digest("hex").slice(0, 16);
const manifest = {
  mode: "chunked",
  format: "erofs-zstd",
  totalSize,
  chunkSize: CHUNK_SIZE,
  estimatedBootBytes: Math.min(totalSize, Math.round(totalSize * 0.22) + 15 * 1024 * 1024),
  etag: `"omarchy-erofs-${digest}"`,
  chunks,
};
writeFileSync(join(PAGES_DIR, "distros", "omarchy.manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`[pack] Ready in ./pages/ (${chunks.length} chunks, total ${(totalSize / (1024 * 1024)).toFixed(1)} MiB)`);
