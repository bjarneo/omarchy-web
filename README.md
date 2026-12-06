# Omarchy in a Tab

Boot real **Omarchy 4.5** (Arch Linux ARM, systemd, Hyprland 0.56, Quickshell, Foot, Neovim, Btop, Fastfetch) locally inside a browser tab — no remote desktop stream, no VNC, and no server-side VM.

- **Live site:** https://try.omarchy.org/
- **Old URLs:** https://omarchy-web.dothash.workers.dev/ and https://bjarneo.github.io/omarchy-web/ redirect to https://try.omarchy.org/.

## How it works

- **Linux 7.3.4 compiled to WebAssembly** (`unkernel.wasm`) runs the real Linux kernel, MMU, overlayfs, cgroups, and zstd EROFS natively in Wasm.
- **`kwemu` aarch64 JIT** runs unmodified Arch Linux ARM binaries across up to 16 Web Workers (SMP).
- **`gpu-worker.js` and `virgl.wasm` over WebGL2** run the `virtio-gpu` 3D renderer (`/dev/dri/card0`) on a dedicated Web Worker with zero-copy `ImageBitmap` presentation and automatic resolution scaling for integrated and software GPUs.
- **Static Astro + Tailwind site on Cloudflare R2:** one Worker serves the app and the disk chunks from R2 with native `COOP`/`COEP` headers. On hosts that cannot send these headers, such as `npm run serve:pages`, `public/sw.js` injects them. `public/sw.js` also stitches HTTP `Range` requests across `≤45 MiB` static chunks of a boot-ordered zstd EROFS rootfs (`omarchy.erofs` with a `KWDISTRO` sequential prefetch header), and caches streamed 4 MiB blocks + Wasm modules locally in Cache Storage for near-zero-network repeat boots. Your changes persist locally in IndexedDB.

## Build & run locally

The image build uses `fakeroot`, `bsdtar`, and `mkfs.ext4`.
The static bundle also needs `mkfs.erofs`, Python 3, and ImageMagick.
The bundle limits guest wallpapers to 1920×1080 to reduce image decode time and memory use.

```bash
# 0. Install Astro + Tailwind CSS dependencies
npm install

# 1. Build Arch Linux ARM base + install Omarchy 4.5 onto gpu/omarchy.img
REBUILD_BASE=1 REBUILD_DATA=1 ./gpu/build.sh

# 2. Build the Astro + Tailwind frontend & run the local web server
npm run build && npm run serve
# Open http://127.0.0.1:8640/  (or run `npm run dev` for Astro HMR)

# 3. Pack the static bundle into ./pages/
npm run pack

# 4. Test the bundle locally without server COOP/COEP headers. sw.js adds them.
npm run serve:pages
# Open http://127.0.0.1:8641/
```

To apply guest changes to a cached image, rebuild the bundle:

```bash
REPACK=1 npm run pack
```

## Tests

Run the regression tests with Node.js 24 or later:

```bash
npm test
```

The tests cover disk streams, cache versions, boot cancellation, guest input, GPU errors, and HTTP responses.
They do not require disk images or a desktop session.
The wallpaper archive test also uses Python 3 and ImageMagick. It skips the check if either tool is absent.

## Deploy to Cloudflare R2

One Worker serves the whole site from one R2 bucket. The default URL is `https://omarchy-web.<account>.workers.dev`. You do not need a domain.

R2 holds 2 kinds of objects:

- `distros/chunks/<digest16>/NNN.bin` holds the disk chunks. The folder name is the image digest, so the Worker serves the chunks as immutable.
- `site/<release>/` holds the app, the Wasm runtime and the disk manifest. The release ID is a hash of the files.

`gpu/deploy-cloudflare.sh` uploads the chunks first, then the app release. It deploys the Worker last with `SITE_RELEASE=<release>`, which makes the release live. Each upload writes a `.complete` marker, so a repeat run skips the uploads that are done.

To log in one time, run:

```bash
npx wrangler login
```

To deploy a release, run:

```bash
npm run pack
npm run deploy
```

The script creates the `omarchy-web` R2 bucket if it does not exist. If your login has more than 1 Cloudflare account, set `CLOUDFLARE_ACCOUNT_ID`.

To test the Cloudflare setup on your computer, run `npm run deploy:local`. This uploads to local R2 and starts `wrangler dev` on http://127.0.0.1:8787/.

To roll back, deploy the Worker with an earlier release ID from the R2 bucket:

```bash
npx wrangler@4.169.1 deploy --config gpu/cloudflare/wrangler.jsonc --var SITE_RELEASE:<release>
```

Old releases and old disk versions stay in R2. Each disk version is about 1.2 GB, and the R2 free plan includes 10 GB. Delete old versions in the Cloudflare dashboard.

To add a custom domain, uncomment the `routes` line in `gpu/cloudflare/wrangler.jsonc` and deploy again.

## Cloudflare redirect

The Worker sends every request to https://try.omarchy.org/ and serves no files from R2. The `REDIRECT_URL` var in `gpu/cloudflare/wrangler.jsonc` turns on this redirect. Every path goes to the home page, because https://try.omarchy.org/ has no copy of the old paths.

The Worker also serves a new `/sw.js`. When a browser checks the old service worker for updates, it installs the new one. The new service worker deletes Cache Storage and unregisters itself. IndexedDB keeps the visitor's VM changes.

To deploy the redirect without an upload to R2, run:

```bash
npx wrangler@4.169.1 deploy --config gpu/cloudflare/wrangler.jsonc
```

`npm run deploy` also keeps the redirect. `npm run deploy:local` turns off the redirect, so `wrangler dev` serves the site.

To serve the site again, remove the `vars` line from `gpu/cloudflare/wrangler.jsonc` and run `npm run deploy`.

## GitHub Pages redirect

https://bjarneo.github.io/omarchy-web/ sends every path to https://try.omarchy.org/. Before the redirect, it removes the old service worker and its Cache Storage. IndexedDB keeps the visitor's VM changes on the old origin.

The redirect pages are in `gpu/gh-pages-redirect/`. To publish them to the `gh-pages` branch, run:

```bash
npm run deploy:pages
```

Each run replaces the `gh-pages` branch with one new commit.
