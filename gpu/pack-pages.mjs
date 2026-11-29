#!/usr/bin/env node
// Flattens gpu/arch.ext4 + gpu/omarchy.img into a lean, boot-ordered,
// zstd-compressed EROFS image (omarchy.erofs) with an unkernel KWDISTRO
// prefetch header, splits it into <=45 MiB chunks under a content-versioned
// folder, and assembles ./pages/ for Cloudflare R2.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
  closeSync,
} from "node:fs";
import { join } from "node:path";
import { createKernel, nodeFs } from "./pkg/package/dist/node.mjs";

const GPU_DIR = new URL(".", import.meta.url).pathname;
const ROOT_DIR = join(GPU_DIR, "..");
const PAGES_DIR = join(ROOT_DIR, "pages");
const OUT_DIR = join(GPU_DIR, "cache", "erofs-out");
const BOOT_TAR = join(OUT_DIR, "boot.tar");
const COLD_TAR = join(OUT_DIR, "cold.tar");
const EROFS_PATH = join(OUT_DIR, "omarchy.erofs");
const CHUNK_SIZE = 45 * 1024 * 1024; // 45 MiB, far below Wrangler's 300 MiB R2 upload limit
const MKFS_EROFS = process.env.MKFS_EROFS || (existsSync("/tmp/opencode/erofs-x86/usr/bin/mkfs.erofs") ? "/tmp/opencode/erofs-x86/usr/bin/mkfs.erofs" : "mkfs.erofs");

mkdirSync(OUT_DIR, { recursive: true });

function stampKwDistroHeader(filePath, { totalSize, prefetch, background = 0, distro = "omarchy", image = "omarchy-4.5-erofs" }) {
  const fd = openSync(filePath, "r+");
  try {
    // Sanity check: EROFS superblock magic must sit at offset 1024
    const sb = Buffer.alloc(4);
    readSync(fd, sb, 0, 4, 1024);
    if (sb.readUInt32LE(0) !== 0xe0f5e1e2) {
      throw new Error(`Expected EROFS magic at offset 1024, got 0x${sb.readUInt32LE(0).toString(16)}`);
    }
    const hdr = Buffer.alloc(136, 0);
    hdr.write("KWDISTRO", 0, 8, "ascii");
    hdr.writeUInt32LE(1, 8);
    hdr.writeUInt32LE(136, 12);
    hdr.writeBigUInt64LE(BigInt(totalSize), 16);
    hdr.writeBigUInt64LE(BigInt(prefetch), 24);
    hdr.write(distro.slice(0, 31), 32, "utf8");
    hdr.write(image.slice(0, 63), 64, "utf8");
    hdr.writeBigUInt64LE(BigInt(background), 128);
    writeSync(fd, hdr, 0, hdr.length, 0);
  } finally {
    closeSync(fd);
  }
}

let bootPrefetchBytes = 0;

if (!existsSync(EROFS_PATH) || process.env.REPACK === "1") {
  rmSync(BOOT_TAR, { force: true });
  rmSync(COLD_TAR, { force: true });
  rmSync(EROFS_PATH, { force: true });
  console.log("[pack] Booting guest (snapshot mode) to tune, trim & export boot-ordered rootfs tars...");
  const vm = await createKernel({
    worker: true,
    cpus: 4,
    memoryMiB: 3072,
    distro: join(GPU_DIR, "arch.ext4"),
    // Use snapshot: true so we don't mutate gpu/omarchy.img while trimming for GitHub Pages!
    disks: [{ kind: "file", path: join(GPU_DIR, "omarchy.img"), snapshot: true }],
    mounts: {
      "/mnt/out": { fs: nodeFs(OUT_DIR), readOnly: false, timeout: 120000 },
      "/mnt/guest": { fs: nodeFs(join(GPU_DIR, "guest")), readOnly: true, timeout: 120000 },
    },
    log: (m) => console.log(`[host] ${m}`),
  });

  const exportScript = `
set -euo pipefail

# Sync latest desktop service & launcher scripts from gpu/guest/
install -m 0755 /mnt/guest/omarchy-desktop /usr/local/bin/omarchy-desktop
install -m 0644 /mnt/guest/seatd.service /etc/systemd/system/seatd.service
install -m 0644 /mnt/guest/omarchy-desktop.service /etc/systemd/system/omarchy-desktop.service

# Apply shared browser-VM tuning (offline mode masks unused networkd/resolved too)
OFFLINE_BROWSER=1 bash /mnt/guest/tune-browser.sh

# Drop heavy packages not needed for the browser desktop demo (while keeping all of
# Omarchy 4.5 core, Hyprland, Quickshell, Foot, Neovim, Btop, Fastfetch, Lazygit,
# Starship, Imv, Omacalc, Hype, PipeWire, and every Omarchy theme with 1 background each).
drop=()
for p in qt6-multimedia qt6-multimedia-ffmpeg ffmpeg nautilus nautilus-python aether omawrite \
         webkit2gtk-4.1 ghostscript netpbm gst-plugins-bad gst-plugins-bad-libs gst-plugins-base \
         gst-plugins-base-libs gstreamer localsearch tinysparql exiv2 v4l-utils \
         qt6-translations binutils vim-runtime vim plymouth omarchy-themes-intros sddm; do
  pacman -Qq "$p" >/dev/null 2>&1 && drop+=("$p")
done
if (( \${#drop[@]} > 0 )); then
  pacman -Rdd --noconfirm "\${drop[@]}" || true
fi

# Verify no broken shared library links on core desktop & terminal binaries
for bin in /usr/bin/Hyprland /usr/bin/start-hyprland /usr/bin/quickshell /usr/bin/foot /usr/bin/btop /usr/bin/fastfetch /usr/bin/nvim /usr/bin/seatd /usr/bin/dbus-broker; do
  if ldd "$bin" 2>&1 | grep -q "not found"; then
    echo "ERROR: broken shared library in $bin:"
    ldd "$bin" | grep "not found"
    exit 1
  fi
done

# Strip runtime-unused docs, headers, static archives, cmake, gir, non-English locales,
# duplicate /etc/skel/.local (56 MB / 10k nvim files already copied to /home/omarchy/.local),
# offline pacman sync dbs, default Hyprland 47 MB anime wallpapers, duplicate icon variants, and caches.
rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/gtk-doc/* \
       /usr/share/gir-1.0/* /usr/share/i18n/* /usr/share/qt6/doc/* \
       /usr/include/* /usr/lib/cmake/* /usr/lib/pkgconfig/* \
       /usr/lib/libQt6*.a /usr/lib/*.a /usr/lib/objects-RelWithDebInfo \
       /usr/share/hypr/wall*.png /usr/share/sddm /usr/share/osinfo \
       /usr/share/libwacom /usr/share/licenses /usr/share/kbd \
       /usr/share/fonts/gsfonts /usr/share/fonts/WOFF2 /usr/share/poppler \
       /usr/bin/gtk4-rendernode-tool \
       /etc/skel/.local /var/lib/pacman/sync/* \
       /var/cache/pacman/pkg/* /var/log/journal/* /tmp/* /root/setup.log 2>/dev/null || true

# Trim 157 MB of redundant icon themes & duplicate high-DPI PNG sizes while preserving
# Yaru cursors + scalable SVGs, Adwaita, and hicolor (~140 MB & 100k inodes saved!).
if [ -d /usr/share/icons ]; then
  rm -rf /usr/share/icons/Yaru-* /usr/share/icons/HighContrast /usr/share/icons/AdwaitaLegacy 2>/dev/null || true
  if [ -d /usr/share/icons/Yaru ]; then
    rm -rf /usr/share/icons/Yaru/256x256* /usr/share/icons/Yaru/48x48* \
           /usr/share/icons/Yaru/32x32* /usr/share/icons/Yaru/24x24* \
           /usr/share/icons/Yaru/22x22* /usr/share/icons/Yaru/16x16* \
           /usr/share/icons/Yaru/8x8* 2>/dev/null || true
  fi
fi

# Keep only English locales (saves ~250 MB)
if [ -d /usr/share/locale ]; then
  find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en*' ! -name 'locale.alias' -exec rm -rf {} + 2>/dev/null || true
fi
# Trim unused huge Noto scripts while keeping Latin/Sans/Serif/Mono/Emoji + JetBrains Mono Nerd
if [ -d /usr/share/fonts/noto ]; then
  find /usr/share/fonts/noto -maxdepth 1 -type f \
    ! -name 'NotoSans-*' ! -name 'NotoSerif-*' ! -name 'NotoSansMono-*' \
    ! -name 'NotoColorEmoji*' ! -name 'NotoSansSymbols*' -delete 2>/dev/null || true
  fc-cache -f >/dev/null 2>&1 || true
fi

mkdir -p /mnt/rootbind
mount --bind / /mnt/rootbind
printf 'omarchy\\n' > /mnt/rootbind/usr/lib/kw-distro
printf 'omarchy-4.5-erofs\\n' > /mnt/rootbind/usr/lib/kw-image

# Ensure empty mountpoints exist inside the flattened image
mkdir -p /mnt/rootbind/{proc,sys,dev,run,tmp,data,mnt}

echo "[guest] Merged rootfs size before packing:"
du -sh /mnt/rootbind

# Partition files into Tier 0 (boot + desktop + interactive terminal/menu hot-set)
# and Tier 1 (cold remainder) so Pass 1 + Pass 2 (--incremental=data) pack every
# boot-critical file contiguously at the front of omarchy.erofs for sequential prefetch.
python3 - <<'PY'
import os, subprocess, stat

ROOT = "/mnt/rootbind"

# Discover transitive shared libraries of core boot, compositor, shell, and terminal binaries
seed_bins = [
    "/usr/lib/systemd/systemd",
    "/usr/lib/systemd/systemd-udevd",
    "/usr/lib/systemd/systemd-journald",
    "/usr/lib/systemd/systemd-logind",
    "/usr/lib/systemd/systemd-tmpfiles",
    "/usr/lib/systemd/systemd-sysctl",
    "/usr/lib/systemd/systemd-user-sessions",
    "/usr/bin/systemctl",
    "/usr/bin/udevadm",
    "/usr/bin/dbus-broker",
    "/usr/bin/dbus-broker-launch",
    "/usr/bin/seatd",
    "/usr/bin/start-hyprland",
    "/usr/bin/Hyprland",
    "/usr/bin/hyprctl",
    "/usr/bin/quickshell",
    "/usr/bin/kwbox",
    "/usr/bin/bash",
    "/usr/bin/foot",
    "/usr/bin/footclient",
    "/usr/bin/socat",
    "/usr/bin/jq",
    "/usr/bin/pipewire",
    "/usr/bin/wireplumber",
    "/usr/bin/runuser",
    "/usr/bin/su",
    "/usr/bin/agetty",
    "/usr/bin/login",
    "/usr/bin/setsid",
    "/usr/bin/systemd-cat",
    "/usr/bin/fc-match",
    "/usr/bin/awk",
    "/usr/bin/sed",
    "/usr/bin/grep",
    "/usr/bin/find",
    "/usr/bin/ps",
    "/usr/bin/pgrep",
    "/usr/bin/cat",
    "/usr/bin/ls",
    "/usr/bin/readlink",
    "/usr/bin/id",
    "/usr/bin/sleep",
    "/usr/bin/install",
    "/usr/bin/chmod",
    "/usr/bin/mount",
    "/usr/bin/umount",
    "/usr/bin/ln",
    "/usr/bin/mkdir",
    "/usr/bin/rm",
    "/usr/bin/tr",
    "/usr/bin/sort",
    "/usr/bin/head",
    "/usr/bin/tail",
    "/usr/bin/cut",
    "/usr/bin/env",
    "/usr/bin/dirname",
    "/usr/bin/basename",
    "/usr/bin/stat",
    "/usr/bin/dbus-update-activation-environment",
    "/usr/lib/dri/libdril_dri.so",
    "/usr/lib/libEGL_mesa.so.0",
    "/usr/lib/libGLESv2.so.2",
    "/usr/lib/qt6/plugins/platforms/libqwayland.so",
    "/usr/lib/qt6/plugins/imageformats/libqwebp.so",
    "/usr/lib/qt6/plugins/imageformats/libqsvg.so",
]

# Giant sparsely-paged libraries & non-boot user data excluded from sequential prefetch
SPARSE_EXCLUDE_PREFIXES = (
    "usr/lib/libicudata",
    "usr/lib/libjxl",
    "usr/lib/libglycin",
    "usr/lib/libSPIRV-Tools-opt",
    "usr/lib/udev/hwdb",
    "usr/share/icons/Yaru/cursors/wait",
    "usr/share/icons/Yaru/cursors/half-busy",
    "usr/share/icons/Yaru/cursors/progress",
    "usr/share/omarchy/default/i18n/translation-manifest.json",
    "etc/skel/",
    "etc/ca-certificates/",
    "etc/ssl/certs/",
    "etc/pacman.d/gnupg/",
    "home/omarchy/.local/share/",
    "usr/lib/qt6/qml/QtQuick/Controls/",
    "usr/lib/qt6/qml/QtQuick/Templates/",
    "usr/lib/qt6/qml/QtQuick/Effects/",
    "usr/lib/qt6/qml/QtQuick/Shapes/",
    "usr/lib/qt6/qml/QtQuick/Dialogs/",
    "usr/lib/qt6/qml/QtQuick/VirtualKeyboard/",
    "usr/lib/qt6/qml/QtQuick/Particles/",
    "usr/share/omarchy/migrations/",
    "usr/share/omarchy/install/",
)

hot_paths = set()

def add_resolved(abs_path):
    cur = abs_path
    seen = set()
    while cur and cur not in seen:
        seen.add(cur)
        rel = cur.lstrip("/")
        if rel:
            hot_paths.add(rel)
        full = os.path.join(ROOT, rel)
        if os.path.islink(full):
            target = os.readlink(full)
            cur = os.path.normpath(target if target.startswith("/") else os.path.join(os.path.dirname(cur), target))
        else:
            break

for b in seed_bins:
    if os.path.lexists(os.path.join(ROOT, b.lstrip("/"))):
        add_resolved(b)
        try:
            out = subprocess.check_output(["ldd", b], stderr=subprocess.DEVNULL, text=True)
            for line in out.splitlines():
                parts = line.strip().split()
                for tok in parts:
                    if tok.startswith("/"):
                        add_resolved(tok)
        except Exception:
            pass

HOT_PREFIXES = (
    "bin",
    "sbin",
    "lib",
    "lib64",
    "etc/",
    "home/omarchy/.config/",
    "home/omarchy/.local/state/omarchy/",
    "home/omarchy/.cache/",
    "home/omarchy/.bash",
    "home/omarchy/.profile",
    "usr/local/",
    "usr/lib/os-release",
    "usr/lib/kw-",
    "usr/lib/systemd/",
    "usr/lib/udev/",
    "usr/lib/tmpfiles.d/",
    "usr/lib/sysusers.d/",
    "usr/lib/security/",
    "usr/lib/pam.d/",
    "usr/lib/dbus-1.0/",
    "usr/lib/dri/",
    "usr/lib/libEGL",
    "usr/lib/libGL",
    "usr/lib/libgbm",
    "usr/lib/libgallium",
    "usr/lib/libLLVM",
    "usr/lib/libdrm",
    "usr/lib/libwayland",
    "usr/lib/libnss_",
    "usr/lib/libpam",
    "usr/lib/qt6/plugins/platforms/",
    "usr/lib/qt6/plugins/wayland-",
    "usr/lib/qt6/plugins/imageformats/libqwebp.so",
    "usr/lib/qt6/plugins/imageformats/libqsvg.so",
    "usr/lib/qt6/plugins/imageformats/libqjpeg.so",
    "usr/lib/qt6/plugins/iconengines/",
    "usr/lib/qt6/qml/QtQuick/",
    "usr/lib/qt6/qml/QtQml/",
    "usr/lib/qt6/qml/Qt/",
    "usr/lib/qt6/qml/Quickshell/",
    "usr/lib/spa-0.2/",
    "usr/lib/pipewire-0.3/",
    "usr/lib/wireplumber-0.5/",
    "usr/lib/locale/",
    "usr/lib/gconv/gconv-modules",
    "usr/share/dbus-1/",
    "usr/share/glib-2.0/schemas/",
    "usr/share/mime/mime.cache",
    "usr/share/alsa/",
    "usr/share/omarchy/default/",
    "usr/share/omarchy/shell/",
    "usr/share/omarchy/bin/",
    "usr/share/omarchy/config/",
    "usr/share/omarchy/logo.txt",
    "usr/share/omarchy/themes/tokyo-night/",
    "usr/share/X11/xkb/",
    "usr/share/xkeyboard-config-2/",
    "usr/share/fonts/TTF/",
    "usr/share/fonts/Adwaita/",
    "usr/share/fonts/noto/NotoSans-Regular",
    "usr/share/fonts/noto/NotoSans-Bold",
    "usr/share/fonts/noto/NotoSansMono",
    "usr/share/fontconfig/",
    "var/cache/fontconfig/",
    "var/lib/systemd/linger/",
    "var/lib/dbus/",
    "usr/share/icons/Yaru/cursors/",
    "usr/share/icons/Yaru/cursor.theme",
    "usr/share/icons/Yaru/index.theme",
    "usr/share/icons/hicolor/index.theme",
    "usr/share/icons/Adwaita/index.theme",
    "usr/share/icons/default/",
    "usr/share/terminfo/x/xterm-256color",
    "usr/share/terminfo/f/foot",
    "usr/share/wireplumber/",
    "usr/share/pipewire/",
    "usr/share/zoneinfo/UTC",
    "usr/share/glvnd/",
)

def is_hot(rel):
    for excl in SPARSE_EXCLUDE_PREFIXES:
        if rel.startswith(excl):
            return False
    if rel in hot_paths:
        return True
    for p in HOT_PREFIXES:
        if rel.startswith(p) or rel == p.rstrip("/"):
            return True
    return False

dirs = ["."]
entries = [] # (rel, st_ino, is_dir)
hot_inos = set()

for dirpath, dirnames, filenames in os.walk(ROOT, followlinks=False):
    dirnames.sort()
    filenames.sort()
    rel_dir = os.path.relpath(dirpath, ROOT)
    if rel_dir != ".":
        dirs.append(rel_dir)
    for name in dirnames:
        full = os.path.join(dirpath, name)
        st = os.lstat(full)
        if stat.S_ISLNK(st.st_mode):
            rel = os.path.relpath(full, ROOT)
            entries.append((rel, st.st_ino))
            if is_hot(rel):
                hot_inos.add(st.st_ino)
    for name in filenames:
        full = os.path.join(dirpath, name)
        st = os.lstat(full)
        rel = os.path.relpath(full, ROOT)
        entries.append((rel, st.st_ino))
        if is_hot(rel):
            hot_inos.add(st.st_ino)

boot_list = list(dirs)
cold_list = list(dirs)
boot_files = 0
cold_files = 0
boot_sizes = []
for rel, ino in entries:
    if is_hot(rel) or ino in hot_inos:
        boot_list.append(rel)
        boot_files += 1
        try:
            st = os.lstat(os.path.join(ROOT, rel))
            if stat.S_ISREG(st.st_mode):
                boot_sizes.append((st.st_size, rel))
        except Exception:
            pass
    else:
        cold_list.append(rel)
        cold_files += 1

boot_sizes.sort(reverse=True)
print("[guest] Top 20 largest files in boot.tar:")
for sz, rel in boot_sizes[:20]:
    print(f"  {sz/1048576:6.2f} MiB  {rel}")

with open("/tmp/boot.list", "wb") as f:
    for item in boot_list:
        f.write(item.encode("utf-8") + b"\\0")
with open("/tmp/cold.list", "wb") as f:
    for item in cold_list:
        f.write(item.encode("utf-8") + b"\\0")

print(f"[guest] Partitioned rootfs: {boot_files} hot boot/desktop files, {cold_files} cold files, {len(dirs)} dirs")
PY

echo "[guest] Streaming boot.tar & cold.tar to /mnt/out/..."
tar --one-file-system --numeric-owner --no-recursion -C /mnt/rootbind --null -T /tmp/boot.list -cf /mnt/out/boot.tar
tar --one-file-system --numeric-owner --no-recursion -C /mnt/rootbind --null -T /tmp/cold.list -cf /mnt/out/cold.tar
rm -f /tmp/boot.list /tmp/cold.list
umount /mnt/rootbind
rmdir /mnt/rootbind
ls -lh /mnt/out/boot.tar /mnt/out/cold.tar
`;

  try {
    const proc = await vm.spawn("/bin/bash", ["-c", exportScript], { user: "root", pty: false, timeout: 180000 });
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
      throw new Error(`rootfs export failed: ${JSON.stringify(end)}`);
    }
    vm.exec("/usr/bin/systemctl", ["poweroff"], { user: "root" }).catch(() => {});
    await vm.exited;
  } finally {
    await vm.stop({ code: 0, reason: "export done" }).catch(() => {});
  }

  const env = { ...process.env };
  if (MKFS_EROFS.includes("/tmp/opencode/erofs-x86")) {
    env.LD_LIBRARY_PATH = `/tmp/opencode/erofs-x86/usr/lib:${env.LD_LIBRARY_PATH || ""}`;
  }

  // Keep the guest's image decode cost within the supported display sizes.
  execFileSync("python3", [join(GPU_DIR, "optimize-wallpapers.py"), BOOT_TAR, COLD_TAR], { stdio: "inherit" });

  console.log(`[pack] Pass 1: compressing boot.tar -> ${EROFS_PATH} with ${MKFS_EROFS} (-zzstd,9, 4K pclusters)...`);
  execFileSync(MKFS_EROFS, [
    "--tar=f",
    "-zzstd,9",
    "-d1",
    "-L", "kwroot",
    EROFS_PATH,
    BOOT_TAR,
  ], { stdio: "inherit", env });
  const pass1Size = statSync(EROFS_PATH).size;
  console.log(`[pack] Pass 1 (4K-pcluster zstd boot hot-set) size: ${(pass1Size / (1024 * 1024)).toFixed(1)} MiB (${pass1Size} bytes)`);

  console.log(`[pack] Pass 2: appending cold.tar (--incremental=data -zzstd,9, 4K pclusters)...`);
  const r2 = spawnSync(MKFS_EROFS, [
    "--tar=f",
    "--incremental=data",
    "-zzstd,9",
    "-L", "kwroot",
    EROFS_PATH,
    COLD_TAR,
  ], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024, env });
  if (r2.stderr) process.stderr.write(r2.stderr);
  if (r2.status !== 0) {
    throw new Error(`mkfs.erofs Pass 2 failed with exit ${r2.status}`);
  }
  const metaMatch = /Filesystem new metadata blocks:\s*(\d+)/.exec((r2.stdout || "") + "\n" + (r2.stderr || ""));
  const newMetaBytes = metaMatch ? Number(metaMatch[1]) * 4096 : 16 * 1024 * 1024;
  console.log(`[pack] Pass 2 merged metadata zone: ${(newMetaBytes / (1024 * 1024)).toFixed(1)} MiB`);

  rmSync(BOOT_TAR, { force: true });
  rmSync(COLD_TAR, { force: true });

  const finalSize = statSync(EROFS_PATH).size;
  // Prefetch covers 100% of Pass 1 (LZ4 boot + desktop + terminal hot-set) PLUS 100% of
  // Pass 2's merged directory metadata zone immediately following Pass 1, aligned to 256 KiB.
  const align256k = (n) => Math.ceil(n / 262144) * 262144;
  bootPrefetchBytes = Math.min(finalSize, align256k(pass1Size + newMetaBytes + 512 * 1024));
  stampKwDistroHeader(EROFS_PATH, {
    totalSize: finalSize,
    prefetch: bootPrefetchBytes,
    background: 0,
    distro: "omarchy",
    image: "omarchy-4.5-erofs",
  });
  console.log(`[pack] Stamped KWDISTRO header: prefetch=${(bootPrefetchBytes / (1024 * 1024)).toFixed(1)} MiB of ${(finalSize / (1024 * 1024)).toFixed(1)} MiB`);

  const fsckBin = MKFS_EROFS.replace(/mkfs\.erofs$/, "fsck.erofs");
  if (existsSync(fsckBin)) {
    execFileSync(fsckBin, [EROFS_PATH], { stdio: "inherit", env });
  }
}

const totalSize = statSync(EROFS_PATH).size;
// Read prefetch from KWDISTRO header if reusing cached omarchy.erofs
if (!bootPrefetchBytes) {
  const fd = openSync(EROFS_PATH, "r");
  const hdr = Buffer.alloc(136);
  readSync(fd, hdr, 0, 136, 0);
  closeSync(fd);
  if (hdr.subarray(0, 8).toString("ascii") === "KWDISTRO") {
    bootPrefetchBytes = Number(hdr.readBigUInt64LE(24));
  }
}

console.log(`[pack] omarchy.erofs size: ${(totalSize / (1024 * 1024)).toFixed(1)} MiB (${totalSize} bytes)`);

// Build Astro + Tailwind static frontend into ./dist/
console.log("[pack] Building Astro + Tailwind static site...");
execFileSync("npm", ["run", "build"], { cwd: ROOT_DIR, stdio: "inherit" });

// Assemble ./pages/ static bundle
rmSync(PAGES_DIR, { recursive: true, force: true });
mkdirSync(join(PAGES_DIR, "distros", "chunks"), { recursive: true });
mkdirSync(join(PAGES_DIR, "unkernel"), { recursive: true });

cpSync(join(ROOT_DIR, "dist"), PAGES_DIR, { recursive: true });
for (const entry of ["web.mjs", "unkernel.wasm", "virgl.mjs", "virgl.wasm", "kwvk-naga.wasm", "_chunks"]) {
  const src = join(GPU_DIR, "pkg/package/dist", entry);
  if (existsSync(src)) cpSync(src, join(PAGES_DIR, "unkernel", entry), { recursive: true });
}
writeFileSync(join(PAGES_DIR, ".nojekyll"), "");

// Hash omarchy.erofs first: the digest names the chunk folder, so every image
// gets new chunk URLs that are safe to cache forever.
const hash = createHash("sha256");
for await (const d of createReadStream(EROFS_PATH)) hash.update(d);
const digest = hash.digest("hex").slice(0, 16);

// Split omarchy.erofs into <=45 MiB chunks in distros/chunks/<digest>/
const chunks = [];
const numChunks = Math.ceil(totalSize / CHUNK_SIZE);
mkdirSync(join(PAGES_DIR, "distros", "chunks", digest), { recursive: true });
for (let i = 0; i < numChunks; i++) {
  const start = i * CHUNK_SIZE;
  const end = Math.min(totalSize - 1, start + CHUNK_SIZE - 1);
  const name = `chunks/${digest}/${String(i).padStart(3, "0")}.bin`;
  const dstPath = join(PAGES_DIR, "distros", name);
  await new Promise((resolve, reject) => {
    const r = createReadStream(EROFS_PATH, { start, end });
    const w = createWriteStream(dstPath);
    r.on("error", reject);
    w.on("error", reject);
    w.on("finish", resolve);
    r.pipe(w);
  });
  chunks.push(name);
  console.log(`[pack] wrote ${name} (${((end - start + 1) / (1024 * 1024)).toFixed(1)} MiB)`);
}

const estimatedBootBytes = bootPrefetchBytes > 0
  ? Math.min(totalSize, bootPrefetchBytes + 16 * 1024 * 1024)
  : Math.min(totalSize, Math.round(totalSize * 0.25) + 15 * 1024 * 1024);

const runtimeHash = createHash("sha256");
async function hashRuntime(dir, prefix = "") {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      await hashRuntime(join(dir, entry.name), `${relative}/`);
    } else {
      runtimeHash.update(relative + "\0");
      for await (const bytes of createReadStream(join(dir, entry.name))) runtimeHash.update(bytes);
    }
  }
}
await hashRuntime(join(PAGES_DIR, "unkernel"));

const manifest = {
  mode: "chunked",
  format: "erofs-zstd",
  totalSize,
  chunkSize: CHUNK_SIZE,
  prefetchBytes: bootPrefetchBytes,
  estimatedBootBytes,
  etag: `"omarchy-erofs-${digest}"`,
  runtimeVersion: runtimeHash.digest("hex").slice(0, 16),
  chunks,
};
writeFileSync(join(PAGES_DIR, "distros", "omarchy.manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`[pack] Ready in ./pages/ (${chunks.length} chunks, total ${(totalSize / (1024 * 1024)).toFixed(1)} MiB, prefetch ${(bootPrefetchBytes / (1024 * 1024)).toFixed(1)} MiB)`);
