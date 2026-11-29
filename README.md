# Omarchy in a Tab

Boot real **Omarchy 4.5** (Arch Linux ARM, systemd, Hyprland 0.56, Quickshell, Foot, Neovim, Btop, Fastfetch) locally inside a browser tab — no remote desktop stream, no VNC, and no server-side VM.

- **Live site:** https://bjarneo.github.io/omarchy-web/
- **How it's made:** https://bjarneo.github.io/omarchy-web/how-it-works.html

## How it works

- **Linux 7.3.4 compiled to WebAssembly** (`unkernel.wasm`) runs the real Linux kernel, MMU, overlayfs, cgroups, and zstd EROFS natively in Wasm.
- **`kwemu` aarch64 JIT** runs unmodified Arch Linux ARM binaries across up to 16 Web Workers (SMP).
- **`gpu-worker.js` and `virgl.wasm` over WebGL2** run the `virtio-gpu` 3D renderer (`/dev/dri/card0`) on a dedicated Web Worker with zero-copy `ImageBitmap` presentation and automatic resolution scaling for integrated and software GPUs.
- **100% static Astro + Tailwind GitHub Pages delivery:** `public/sw.js` injects `COOP`/`COEP` headers for `SharedArrayBuffer`, stitches HTTP `Range` requests across `≤45 MiB` static chunks of a boot-ordered zstd EROFS rootfs (`omarchy.erofs` with a `KWDISTRO` sequential prefetch header), and caches streamed 4 MiB blocks + Wasm modules locally in Cache Storage for near-zero-network repeat boots. Your changes persist locally in IndexedDB.

## Build & run locally

```bash
# 0. Install Astro + Tailwind CSS dependencies
npm install

# 1. Build Arch Linux ARM base + install Omarchy 4.5 onto gpu/omarchy.img
REBUILD_BASE=1 REBUILD_DATA=1 ./gpu/build.sh

# 2. Build the Astro + Tailwind frontend & run the local web server
npm run build && npm run serve
# Open http://127.0.0.1:8640/  (or run `npm run dev` for Astro HMR)

# 3. Pack a 100% static GitHub Pages bundle into ./pages/
npm run pack

# 4. Test the GitHub Pages bundle locally (without server COOP/COEP headers)
npm run serve:pages
# Open http://127.0.0.1:8641/

# 5. Deploy static ./pages/ bundle to gh-pages
npm run deploy
```

## Browser requirements

- Chrome / Edge 137+, Firefox 153+, or Safari 27+ (requires WebAssembly JSPI + WebGL2).
- First boot streams ~150 MB on demand; two-click confirmation and Cancel are built in.
