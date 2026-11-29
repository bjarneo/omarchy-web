// Omarchy 4.5 in a browser tab — works on both GitHub Pages (chunked zstd EROFS
// via sw.js + COOP/COEP, with direct-chunk fallback if SW is bypassed) and local serve.mjs.
const unkernelUrl = new URL("./unkernel/web.mjs", location.href).href;
const { BaseDisk, checkSupport, createAudioOut, createKernel, domCodeToLinux } = await import(/* @vite-ignore */ unkernelUrl);

let displayW = 1280;
let displayH = 720;
const params = new URLSearchParams(location.search);

const appEl = document.querySelector(".app");
const displayFrame = document.getElementById("display-frame");
const canvas = document.getElementById("screen");
let ctx = null;

// Lazily initialized only in main-thread fallback mode (never before transferControlToOffscreen).
const PROBE_W = 32;
const PROBE_H = 18;
let probeCanvas = null;
let probeCtx = null;

function ensureMainCtx() {
  if (!ctx) {
    ctx = canvas.getContext("2d", { alpha: false, desynchronized: true }) || canvas.getContext("2d", { alpha: false });
  }
  return ctx;
}

function ensureProbeCtx() {
  if (!probeCtx) {
    probeCanvas = typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(PROBE_W, PROBE_H)
      : Object.assign(document.createElement("canvas"), { width: PROBE_W, height: PROBE_H });
    probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true, alpha: false });
  }
  return probeCtx;
}

const stateLabel = document.getElementById("state-label");
const launcherEl = document.getElementById("launcher");
const launcherStatus = document.getElementById("launcher-status");
const launcherErr = document.getElementById("launcher-error");
const downloadNoticeText = document.getElementById("download-notice-text");
const bootBtn = document.getElementById("btn-boot");
const bootBtnLabel = document.getElementById("btn-boot-label");
const disarmBtn = document.getElementById("btn-disarm");
const armHint = document.getElementById("arm-hint");
const cfgCpus = document.getElementById("cfg-cpus");
const cfgMem = document.getElementById("cfg-mem");
const cfgRes = document.getElementById("cfg-res");

const bootOverlay = document.getElementById("boot-overlay");
const bootStageText = document.getElementById("boot-stage-text");
const bootTimerEl = document.getElementById("boot-timer");
const bootProgressBar = document.getElementById("boot-progressbar");
const bootProgressFill = document.getElementById("boot-progress-fill");
const bootProgressMeta = document.getElementById("boot-progress-meta");
const bootTailEl = document.getElementById("boot-tail");
const bootStepEls = [...document.querySelectorAll("#boot-steps li")];
const btnCancelBoot = document.getElementById("btn-cancel-boot");
const focusHint = document.getElementById("focus-hint");

const btnAudio = document.getElementById("btn-audio");
const btnConsole = document.getElementById("btn-console");
const btnShot = document.getElementById("btn-shot");
const btnFullscreen = document.getElementById("btn-fullscreen");
const btnFullscreenLabel = document.getElementById("btn-fullscreen-label");
const btnStop = document.getElementById("btn-stop");
const cfgSuperKey = document.getElementById("cfg-super-key");
const superHint = document.getElementById("super-hint");

const consoleDrawer = document.getElementById("console-drawer");
const consoleOut = document.getElementById("console-output");
const consoleForm = document.getElementById("console-form");
const consoleInput = document.getElementById("console-input");
const btnConsoleClear = document.getElementById("btn-console-clear");
const btnConsoleClose = document.getElementById("btn-console-close");

const telGpu = document.getElementById("tel-gpu");
const telRes = document.getElementById("tel-res");
const telUptime = document.getElementById("tel-uptime");

function pickDefaultCpus(gpuTier = "high") {
  const hc = navigator.hardwareConcurrency || 4;
  if (gpuTier === "software") {
    if (hc >= 16) return "6";
    if (hc >= 8) return "4";
    return "2";
  }
  if (gpuTier === "low") {
    if (hc >= 12) return "6";
    if (hc >= 6) return "4";
    return "2";
  }
  if (hc >= 12) return "8";
  if (hc >= 8) return "6";
  if (hc >= 4) return "4";
  return "2";
}

function pickDefaultMem() {
  const isMobile = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const devMem = navigator.deviceMemory;
  if (isMobile) return "2048";
  if (devMem && devMem <= 4) return "3072";
  return "4096";
}

function pickDefaultRes(gpuTier = "high") {
  if (gpuTier === "software" || gpuTier === "none") return "960x540";
  if (gpuTier === "low") return "1024x576";
  return "1280x720";
}

function parseRes(val) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(val || "").trim());
  if (!m) return [1280, 720];
  return [
    Math.max(640, Math.min(1920, Number(m[1]))),
    Math.max(360, Math.min(1080, Number(m[2]))),
  ];
}

function setSelectValue(sel, val) {
  if (!sel || !val) return;
  if (![...sel.options].some((o) => o.value === val)) {
    const opt = document.createElement("option");
    opt.value = val;
    if (sel === cfgCpus) {
      opt.textContent = `${val} vCPU`;
    } else if (sel === cfgMem) {
      opt.textContent = `${(Number(val) / 1024).toFixed(Number(val) % 1024 === 0 ? 0 : 1)} GiB`;
    } else {
      opt.textContent = val;
    }
    opt.className = "bg-surface text-fg";
    sel.add(opt);
  }
  sel.value = val;
}

setSelectValue(cfgCpus, params.get("cpus") || pickDefaultCpus());
setSelectValue(cfgMem, params.get("mem") || pickDefaultMem());
if (params.get("res")) setSelectValue(cfgRes, params.get("res"));

let gpuProfile = {
  hasGl2: false,
  tier: "high",
  renderer: "",
  maxTex: 0,
  canWorkerGpu: false,
};

let gpuWorker = null;
let gpuWorkerReady = false;
let gpuWorkerFailed = false;
let usingGpuWorker = false;
let canvasTransferred = false;
let workerFps = 0;
let gpuCostMs = 0;
let lastParkedMs = 0;
let lastParkedPresents = 0;
let workerGpuStats = {
  commands: 0,
  fenced: 0,
  parks: 0,
  parkedMs: 0,
  presents: 0,
  reads: 0,
  images: 0,
  errors: 0,
  glErrors: 0,
  lastError: "",
  contextLost: false,
  losses: 0,
  renewals: 0,
};
let workerGpuStatus = {
  state: "idle",
  eager: true,
  loadMs: null,
  error: null,
  what: null,
  webgl: null,
  losses: 0,
  renewals: 0,
};
let workerScanout = null;
let nextShotId = 1;
const pendingShots = new Map();

let vm = null;
let audio = null;
let bootAbort = null;
let shown = false;
let rafId = 0;
let eventDrivenGpu = false;
let timerId = 0;
let bootStartedAt = 0;
let frameCount = 0;
let lastFpsAt = 0;
let renderMode = "virtio-gpu 3D";
let bootProgressPct = 0;
let lastRenderedPct = -1;
let lastRenderedMeta = "";
let lastRenderedStage = "";
let lastRenderedStep = "";
let lastRenderedUptime = "";
let lastRenderedGpu = "";
let downloadedBytes = 0;
let estimatedBootBytes = 110 * 1024 * 1024;
let imageSource = null; // { kind: "erofs", totalSize, estBootBytes, manifest } | { kind: "local", totalSize, estBootBytes }
let firstGpuFrameAt = 0;
let lastRevealProbeAt = 0;

let armed = false;
let disarmTimer = 0;

const consoleLines = [];
const MAX_CONSOLE_LINES = 600;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\|\x1b[()][0-9A-Za-z]|\x1b[=>78]/g;
let consoleRafId = 0;
let consoleDirty = false;
let tailDirty = false;

function fmtMB(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 ** 3)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 20 * 1024 * 1024 ? 1 : 0)} MB`;
}

function setState(state, label) {
  appEl.dataset.state = state;
  stateLabel.textContent = label;
}

function setProgress(pct, stageText) {
  const nextPct = Math.max(bootProgressPct, Math.min(100, Math.round(pct)));
  bootProgressPct = nextPct;
  if (stageText && stageText !== lastRenderedStage) {
    lastRenderedStage = stageText;
    bootStageText.textContent = stageText;
  }
  if (nextPct !== lastRenderedPct) {
    lastRenderedPct = nextPct;
    bootProgressFill.style.transform = `scaleX(${Math.max(0.02, nextPct / 100)})`;
    bootProgressBar.setAttribute("aria-valuenow", String(nextPct));
  }
  const meta = `${nextPct}% · ${fmtMB(downloadedBytes)} streamed`;
  if (meta !== lastRenderedMeta) {
    lastRenderedMeta = meta;
    bootProgressMeta.textContent = meta;
  }
}

function setStep(activeStep) {
  if (activeStep === lastRenderedStep) return;
  lastRenderedStep = activeStep;
  const order = ["kernel", "rootfs", "systemd", "desktop"];
  const idx = order.indexOf(activeStep);
  for (const el of bootStepEls) {
    const i = order.indexOf(el.dataset.step);
    el.classList.toggle("done", i < idx);
    el.classList.toggle("active", i === idx);
  }
}

function flushConsoleDom() {
  consoleRafId = 0;
  if (consoleDirty && !consoleDrawer.hidden) {
    consoleDirty = false;
    consoleOut.textContent = consoleLines.join("\n");
    consoleOut.scrollTop = consoleOut.scrollHeight;
  }
  if (tailDirty && !shown && !bootOverlay.hidden) {
    tailDirty = false;
    bootTailEl.textContent = consoleLines.slice(-8).join("\n");
    bootTailEl.scrollTop = bootTailEl.scrollHeight;
  }
}

function scheduleConsoleFlush() {
  if (consoleRafId) return;
  if ((consoleDirty && !consoleDrawer.hidden) || (tailDirty && !shown && !bootOverlay.hidden)) {
    consoleRafId = requestAnimationFrame(flushConsoleDom);
  }
}

function appendConsole(text) {
  const clean = text.replace(ANSI_RE, "").replace(/\r/g, "");
  if (!clean.trim()) return;
  for (const line of clean.split("\n")) {
    if (!line.trim()) continue;
    consoleLines.push(line);

    if (!shown && vm) {
      if (line.includes("EXT4-fs") || line.includes("erofs") || line.includes("kwblk")) {
        setStep("rootfs");
        setProgress(Math.max(bootProgressPct, 42), "Streaming Arch Linux ARM & Omarchy rootfs…");
      } else if (line.includes("systemd[1]:")) {
        setStep("systemd");
        setProgress(Math.max(bootProgressPct, 62), "Starting systemd, udev, and seatd…");
      } else if (line.includes("Reached target") && line.includes("Basic System")) {
        setProgress(Math.max(bootProgressPct, 74));
      } else if (line.includes("Multi-User System") || line.includes("Omarchy desktop") || line.includes("Seat management")) {
        setStep("desktop");
        setProgress(Math.max(bootProgressPct, 86), "Launching Hyprland compositor & Quickshell…");
      } else if (line.includes("renderer loaded")) {
        setProgress(Math.max(bootProgressPct, 92), "WebGL2 virgl renderer ready — launching desktop…");
      }
    }
  }
  if (consoleLines.length > MAX_CONSOLE_LINES) {
    consoleLines.splice(0, consoleLines.length - MAX_CONSOLE_LINES);
  }
  consoleDirty = true;
  if (!shown) tailDirty = true;
  scheduleConsoleFlush();
}

const IS_LOCAL_DEV = location.hostname === "127.0.0.1" || location.hostname === "localhost";
const log = (msg) => {
  console.log(msg);
  appendConsole(String(msg));
  if (IS_LOCAL_DEV) {
    fetch("./log", { method: "POST", body: `${new Date().toISOString()} ${msg}` }).catch(() => {});
  }
};

function showError(msg) {
  launcherErr.textContent = msg;
  launcherErr.hidden = false;
  setState("error", "Error");
}

function showStatus(msg) {
  launcherStatus.textContent = msg;
  launcherStatus.hidden = !msg;
}

// ── Service Worker registration (GitHub Pages COOP/COEP + chunked EROFS) ──
async function ensureServiceWorker() {
  if (!("serviceWorker" in navigator)) return false;
  navigator.serviceWorker.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m?.type === "omarchy-download-bytes" && vm && !shown) {
      downloadedBytes += m.bytes;
      const frac = Math.min(1, downloadedBytes / estimatedBootBytes);
      const streamedPct = 22 + Math.round(frac * 38); // maps download into 22%..60%
      setProgress(Math.max(bootProgressPct, streamedPct));
    }
  });
  try {
    const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 1200);
        navigator.serviceWorker.addEventListener("controllerchange", () => {
          clearTimeout(t);
          resolve();
        }, { once: true });
      });
    }
    const needsReload = !crossOriginIsolated || !navigator.serviceWorker.controller;
    const lastReload = Number(sessionStorage.getItem("omarchy-sw-reload-at") || 0);
    if (needsReload && reg.active && Date.now() - lastReload > 10000) {
      sessionStorage.setItem("omarchy-sw-reload-at", String(Date.now()));
      location.reload();
      return true;
    }
  } catch (e) {
    console.warn("[sw] registration skipped:", e);
  }
  return false;
}

// Direct chunked DiskBase fallback (zero Service Worker dependency — guarantees
// omarchy.erofs never 404s even if SW is disabled, blocked, or hard-refreshed).
function makeDirectChunkedDisk(manifest, signal) {
  const { totalSize, chunkSize, chunks, etag } = manifest;
  const ver = etag ? `?v=${encodeURIComponent(String(etag).replace(/"/g, ""))}` : "";
  const base = new URL("./distros/", location.href);
  const blockCache = new Map();
  const CACHE_BLK = 256 * 1024;
  const MAX_BLOCKS = 384; // 96 MiB LRU cache

  async function fetchRange(start, end) {
    const first = Math.floor(start / chunkSize);
    const last = Math.floor(end / chunkSize);
    const fetchOne = async (idx) => {
      const cStart = idx * chunkSize;
      const relStart = idx === first ? start - cStart : 0;
      const relEnd = idx === last ? end - cStart : chunkSize - 1;
      const url = new URL(chunks[idx] + ver, base).href;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(url, { headers: { Range: `bytes=${relStart}-${relEnd}` }, signal });
          if (res.status === 200 || res.status === 206) {
            const bytes = new Uint8Array(await res.arrayBuffer());
            const part = res.status === 206 ? bytes : bytes.subarray(relStart, relEnd + 1);
            if (part.byteLength !== relEnd - relStart + 1) throw new Error("Invalid chunk response length");
            return part;
          }
          await res.body?.cancel();
        } catch (err) {
          if (signal?.aborted) throw err;
        }
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
      throw new Error(`Failed to fetch chunk ${chunks[idx]}`);
    };
    const indices = [];
    for (let idx = first; idx <= last; idx++) indices.push(idx);
    const parts = await Promise.all(indices.map(fetchOne));
    const out = new Uint8Array(end - start + 1);
    let pos = 0;
    for (const buf of parts) {
      out.set(buf, pos);
      pos += buf.byteLength;
      downloadedBytes += buf.byteLength;
    }
    if (vm && !shown) {
      const frac = Math.min(1, downloadedBytes / estimatedBootBytes);
      setProgress(Math.max(bootProgressPct, 22 + Math.round(frac * 38)));
    }
    return out;
  }

  function getBlock(bi) {
    let p = blockCache.get(bi);
    if (p) {
      blockCache.delete(bi);
      blockCache.set(bi, p);
      return p;
    }
    const start = bi * CACHE_BLK;
    const end = Math.min(totalSize - 1, start + CACHE_BLK - 1);
    p = fetchRange(start, end).catch((err) => {
      if (blockCache.get(bi) === p) blockCache.delete(bi);
      throw err;
    });
    blockCache.set(bi, p);
    if (blockCache.size > MAX_BLOCKS) {
      blockCache.delete(blockCache.keys().next().value);
    }
    return p;
  }

  const diskBase = {
    size: totalSize,
    identity: `chunked-erofs ${etag || totalSize}`,
    async read(off, len) {
      signal?.throwIfAborted();
      if (len > CACHE_BLK) return fetchRange(off, off + len - 1);
      const firstBi = Math.floor(off / CACHE_BLK);
      const lastBi = Math.floor((off + len - 1) / CACHE_BLK);
      const blks = [];
      for (let bi = firstBi; bi <= lastBi; bi++) blks.push(getBlock(bi));
      const resolved = await Promise.all(blks);
      if (firstBi === lastBi) {
        const inBlk = off - firstBi * CACHE_BLK;
        return resolved[0].subarray(inBlk, inBlk + len);
      }
      const out = new Uint8Array(len);
      let pos = 0;
      for (let i = 0; i < resolved.length; i++) {
        const bi = firstBi + i;
        const cur = off + pos;
        const inBlk = cur - bi * CACHE_BLK;
        const take = Math.min(len - pos, CACHE_BLK - inBlk);
        out.set(resolved[i].subarray(inBlk, inBlk + take), pos);
        pos += take;
      }
      return out;
    },
  };
  return new BaseDisk(diskBase);
}

// ── Two-click confirmation helpers ─────────────────────────────────
function disarmBoot() {
  armed = false;
  clearTimeout(disarmTimer);
  disarmTimer = 0;
  bootBtn.dataset.armed = "false";
  bootBtnLabel.textContent = "Boot Omarchy";
  disarmBtn.hidden = true;
  armHint.textContent = "Requires two clicks to prevent accidental downloads.";
}

function armBoot() {
  armed = true;
  showStatus("");
  launcherErr.hidden = true;
  bootBtn.dataset.armed = "true";
  bootBtnLabel.textContent = `Click again to download & boot (~${fmtMB(estimatedBootBytes)})`;
  disarmBtn.hidden = false;
  armHint.textContent = "Second click starts streaming the OS image. You can cancel at any time.";
  clearTimeout(disarmTimer);
  disarmTimer = setTimeout(disarmBoot, 15000);
}

// ── Preflight capability & image discovery ─────────────────────────
let disksReady = false;
let browserReady = false;

function detectGpuProfile() {
  const isMobile = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  let hasGl2 = false;
  let renderer = "";
  let maxTex = 0;
  let hasFastGl2 = false;
  try {
    const oc = new OffscreenCanvas(1, 1);
    const gl = oc.getContext("webgl2", { powerPreference: "high-performance" });
    if (gl) {
      hasGl2 = true;
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || "");
      maxTex = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    if (hasGl2) {
      const fastGl = new OffscreenCanvas(1, 1).getContext("webgl2", {
        powerPreference: "high-performance",
        failIfMajorPerformanceCaveat: true,
      });
      if (fastGl) {
        hasFastGl2 = true;
        fastGl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    }
  } catch {}

  const forcedTier = params.get("gpu");
  let tier = "high";
  if (!hasGl2) {
    tier = "none";
  } else if (
    !hasFastGl2 ||
    /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|warp|subzero|mesa offscreen/i.test(renderer)
  ) {
    tier = "software";
  } else if (
    isMobile ||
    (maxTex > 0 && maxTex < 8192) ||
    /intel.*(hd graphics|uhd graphics (6\d\d|g1)|bay trail|braswell|cherry|gemini|jasper|apollo)|mali-|adreno|powervr|radeon.*(vega [236]|r[2345]\b)|geforce (gt |mx|8\d\d|9\d\d)/i.test(renderer)
  ) {
    tier = "low";
  }
  if (forcedTier === "high" || forcedTier === "low" || forcedTier === "software") {
    tier = forcedTier;
  }

  const canWorkerGpu =
    hasGl2 &&
    typeof Worker === "function" &&
    typeof canvas.transferControlToOffscreen === "function" &&
    params.get("gpuworker") !== "0";

  return { hasGl2, tier, renderer, maxTex, canWorkerGpu };
}

async function runPreflight() {
  const pfJspi = document.getElementById("pf-jspi");
  const pfCoi = document.getElementById("pf-coi");
  const pfGl = document.getElementById("pf-gl");
  const pfDisk = document.getElementById("pf-disk");

  const sup = await checkSupport();
  const hasJspi = typeof WebAssembly === "object" && typeof WebAssembly.Suspending === "function";
  pfJspi.dataset.ok = hasJspi ? "true" : "false";
  pfJspi.textContent = hasJspi ? "JSPI ready" : "JSPI missing";

  pfCoi.dataset.ok = crossOriginIsolated ? "true" : "warn";
  pfCoi.textContent = crossOriginIsolated ? "SMP Workers" : "Single-thread";

  gpuProfile = detectGpuProfile();
  appEl.dataset.gpuTier = gpuProfile.tier;
  if (!params.get("cpus")) setSelectValue(cfgCpus, pickDefaultCpus(gpuProfile.tier));
  if (!params.get("res")) setSelectValue(cfgRes, pickDefaultRes(gpuProfile.tier));
  const [initW, initH] = parseRes(cfgRes?.value);
  displayW = initW;
  displayH = initH;
  telRes.textContent = `${displayW}×${displayH}`;

  if (gpuProfile.hasGl2) {
    pfGl.dataset.ok = gpuProfile.tier === "software" ? "warn" : "true";
    if (gpuProfile.tier === "software") {
      pfGl.textContent = "WebGL2 · Software";
    } else if (gpuProfile.canWorkerGpu && crossOriginIsolated) {
      pfGl.textContent = "WebGL2 · Worker";
    } else {
      pfGl.textContent = "WebGL2 virgl";
    }
  } else {
    pfGl.dataset.ok = "warn";
    pfGl.textContent = "2D fallback";
  }

  browserReady = sup.ok;
  if (!sup.ok) {
    showError(`Browser missing required WebAssembly support: ${sup.problems.join("; ")}`);
  }

  // 1) Prefer GitHub Pages chunked/single EROFS manifest when present
  try {
    const mRes = await fetch("./distros/omarchy.manifest.json", { cache: "no-cache" });
    if (mRes.ok) {
      const m = await mRes.json();
      if (m && m.totalSize > 0) {
        estimatedBootBytes = m.estimatedBootBytes || Math.min(m.totalSize, 120 * 1024 * 1024);
        imageSource = { kind: "erofs", totalSize: m.totalSize, estBootBytes: estimatedBootBytes, manifest: m };
        disksReady = true;
        pfDisk.dataset.ok = "true";
        pfDisk.textContent = "Omarchy 4.5 EROFS";
        downloadNoticeText.textContent =
          `Streams ~${fmtMB(estimatedBootBytes)} on boot (${fmtMB(m.totalSize)} compressed, cached locally)`;
      }
    }
  } catch {}

  // 2) Fallback to local dev server (serve.mjs /api/status with arch.ext4 + omarchy.img)
  if (!imageSource) {
    try {
      const res = await fetch("./api/status", { cache: "no-store" });
      if (res.ok) {
        const st = await res.json();
        const force = params.get("force") === "1";
        disksReady = !!(st.arch?.exists && st.omarchy?.exists && (st.ready !== false || force));
        if (disksReady) {
          estimatedBootBytes = 120 * 1024 * 1024;
          imageSource = {
            kind: "local",
            totalSize: (st.arch.size || 0) + (st.omarchy.size || 0),
            estBootBytes: estimatedBootBytes,
          };
          pfDisk.dataset.ok = "true";
          pfDisk.textContent = "Omarchy 4.5 ready";
          downloadNoticeText.textContent =
            `Streams ~${fmtMB(estimatedBootBytes)} on boot (11 MB Wasm kernel + lazy OS blocks)`;
        } else {
          pfDisk.dataset.ok = "warn";
          pfDisk.textContent = st.omarchy?.exists ? "Building image…" : "Run gpu/build.sh";
          downloadNoticeText.textContent = "Waiting for local Omarchy disk image build…";
          showError(st.omarchy?.exists
            ? "Omarchy disk image is still building. Reload once gpu/build.sh finishes."
            : "Disk image gpu/omarchy.img is not built yet. Run ./gpu/build.sh first, then reload.");
        }
      }
    } catch {
      pfDisk.dataset.ok = "false";
      pfDisk.textContent = "Image missing";
      downloadNoticeText.textContent = "No OS image manifest found.";
      showError("Could not locate distros/omarchy.manifest.json or local image server.");
    }
  }

  bootBtn.disabled = !browserReady || !disksReady;
}

// Check whether the real desktop (wallpaper / bar / windows) has painted using a
// tiny offscreen downsample so #screen never incurs a GPU->CPU getImageData readback,
// and a lone centered pointer or warning banner cannot falsely trigger reveal.
function hasDesktopPixels() {
  const pCtx = ensureProbeCtx();
  if (!pCtx) return true;
  try {
    pCtx.drawImage(canvas, 0, 0, PROBE_W, PROBE_H);
    const data = pCtx.getImageData(0, 0, PROBE_W, PROBE_H).data;
    let lit = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] + data[i + 1] + data[i + 2] > 28) lit++;
    }
    // Require >= 15% of the 32x18 desktop grid to be non-black
    return lit >= 85;
  } catch {
    return true;
  }
}

function ensureGpuWorker(width, height) {
  if (gpuWorker) return gpuWorker;
  const w = new Worker(new URL("./gpu-worker.js", location.href), {
    type: "module",
    name: "omarchy-gpu",
  });
  const offscreen = canvas.transferControlToOffscreen();
  canvasTransferred = true;
  w.onmessage = (ev) => {
    const m = ev.data;
    switch (m.t) {
      case "log":
        log(m.msg);
        break;
      case "ready":
        gpuWorkerReady = true;
        workerGpuStatus = {
          state: "ready",
          eager: true,
          loadMs: m.loadMs,
          error: null,
          what: m.what,
          webgl: m.webgl,
          losses: 0,
          renewals: 0,
        };
        break;
      case "error":
        failGpuWorker(m.error);
        break;
      case "first-frame":
        if (vm && !shown && !firstGpuFrameAt) {
          onFirstGpuFrame("virtio-gpu 3D (worker)", performance.now());
        }
        break;
      case "desktop-live":
        if (vm && !shown) {
          markDisplayLive("virtio-gpu 3D (worker)");
        }
        break;
      case "resize":
        displayW = m.width;
        displayH = m.height;
        telRes.textContent = `${m.width}×${m.height}`;
        updateCanvasRect();
        break;
      case "stats":
        workerFps = m.fps;
        if (typeof m.gpuCostMs === "number") gpuCostMs = m.gpuCostMs;
        if (m.stats) workerGpuStats = m.stats;
        if (m.status) workerGpuStatus = m.status;
        workerScanout = m.scanout ?? null;
        if (shown && usingGpuWorker) {
          setGpuLabel(`${renderMode} · ${workerFps} fps`);
        }
        break;
      case "shot-reply": {
        const resolve = pendingShots.get(m.id);
        if (resolve) {
          pendingShots.delete(m.id);
          resolve(m.blob ?? null);
        }
        break;
      }
    }
  };
  w.onerror = (e) => {
    failGpuWorker(e.message || String(e));
  };
  const virglUrl = new URL("./unkernel/virgl.mjs", location.href).href;
  w.postMessage(
    {
      t: "init",
      canvas: offscreen,
      virglUrl,
      width,
      height,
      gpuTier: gpuProfile.tier,
    },
    [offscreen],
  );
  gpuWorker = w;
  return w;
}

function failGpuWorker(error) {
  gpuWorkerFailed = true;
  workerGpuStatus = { ...workerGpuStatus, state: "failed", error };
  log(`[host] GPU worker failed: ${error}`);
  if (!usingGpuWorker) return;
  const activeVm = vm;
  cleanupVm();
  launcherEl.hidden = false;
  bootOverlay.hidden = true;
  disarmBoot();
  showError(`The GPU worker failed: ${error}. Reload the page to try again.`);
  activeVm?.stop({ code: 1, reason: "GPU worker failed" }).catch(() => {});
}

// ── Frame loop (GPU worker off-thread, event-driven 3D, or rAF 2D) ──
function setGpuLabel(text) {
  if (text !== lastRenderedGpu) {
    lastRenderedGpu = text;
    telGpu.textContent = text;
  }
}

function onFirstGpuFrame(mode, now) {
  firstGpuFrameAt = now;
  renderMode = mode;
  setGpuLabel(mode);
  setStep("desktop");
  setProgress(95, "Starting Quickshell bar & Tokyo Night desktop…");
  log(`first GPU frame (${mode}) after ${((now - bootStartedAt) / 1000).toFixed(1)}s — waiting for desktop shell`);
}

function markDisplayLive(mode) {
  if (shown) return;
  shown = true;
  renderMode = mode;
  setProgress(100, "Omarchy desktop ready");
  setGpuLabel(mode);
  bootOverlay.hidden = true;
  setState("running", "Running");
  btnShot.hidden = false;
  btnStop.hidden = false;
  btnAudio.hidden = false;
  focusHint.hidden = true;
  setCaptured(true);
  if (usingGpuWorker && gpuWorker) {
    gpuWorker.postMessage({ t: "reveal-done" });
  }
  // Switch clock cadence from 100ms (boot stopwatch) to 1000ms (uptime + fps)
  clearInterval(timerId);
  timerId = setInterval(updateClock, 1000);
  updateClock();
  log(`desktop live (${mode}) after ${((performance.now() - bootStartedAt) / 1000).toFixed(1)}s`);
}

function maybeRevealDesktop(mode, now) {
  if (shown) return;
  if (!firstGpuFrameAt) {
    onFirstGpuFrame(mode, now);
  }
  if (usingGpuWorker) {
    const waitedMs = now - firstGpuFrameAt;
    if (waitedMs > 45000) {
      markDisplayLive(mode);
    } else if (waitedMs > 3000 && bootProgressPct < 99) {
      setProgress(Math.min(99, 95 + Math.floor(waitedMs / 5000)));
    }
    return;
  }
  if (now - lastRevealProbeAt >= 250) {
    lastRevealProbeAt = now;
    const waitedMs = now - firstGpuFrameAt;
    if (hasDesktopPixels() || waitedMs > 45000) {
      markDisplayLive(mode);
    } else if (waitedMs > 3000 && bootProgressPct < 99) {
      setProgress(Math.min(99, 95 + Math.floor(waitedMs / 5000)));
    }
  }
}

function recordMainFrameTiming() {
  const st = vm?.gl?.stats?.gpu;
  if (!st) return;
  const dPres = st.presents - lastParkedPresents;
  if (dPres > 0) {
    const dPark = Math.max(0, st.parkedMs - lastParkedMs);
    const perFrame = dPark / dPres;
    gpuCostMs = gpuCostMs * 0.7 + perFrame * 0.3;
    lastParkedMs = st.parkedMs;
    lastParkedPresents = st.presents;
  }
}

function paintOnce(now) {
  rafId = 0;
  if (!vm || usingGpuWorker) return;
  const mainCtx = ensureMainCtx();
  const gpu = vm.gl?.gpu;
  const g = gpu?.drawFrame(mainCtx);
  if (g === true) {
    frameCount++;
    recordMainFrameTiming();
    maybeRevealDesktop("virtio-gpu 3D (virgl)", now);
  } else if (g === null) {
    const f = vm.frame?.();
    if (f && f.width > 0 && f.height > 0) {
      if (canvas.width !== f.width || canvas.height !== f.height) {
        canvas.width = f.width;
        canvas.height = f.height;
        telRes.textContent = `${f.width}×${f.height}`;
        updateCanvasRect();
      }
      mainCtx.putImageData(new ImageData(f.data, f.width, f.height), 0, 0);
      frameCount++;
      maybeRevealDesktop("framebuffer 2D", now);
    }
  } else if (firstGpuFrameAt && !shown) {
    maybeRevealDesktop(renderMode, now);
  }

  // Only keep continuous rAF running if not event-driven (2D fallback or before 3D scanout attaches)
  if (!eventDrivenGpu || !shown) {
    if (!eventDrivenGpu) rafId = requestAnimationFrame(paintOnce);
  }
}

function scheduleGpuPaint() {
  if (!vm || usingGpuWorker) return;
  // Once the desktop is live, blit immediately on GPU frame presentation (~0.03ms)
  // instead of waiting up to 16.7ms for the next requestAnimationFrame tick!
  if (shown && eventDrivenGpu) {
    const g = vm.gl?.gpu?.drawFrame(ensureMainCtx());
    if (g === true) {
      frameCount++;
      recordMainFrameTiming();
      return;
    }
    if (g === false) return;
  }
  if (rafId) return;
  rafId = requestAnimationFrame(paintOnce);
}

function updateClock() {
  if (!bootStartedAt) return;
  const now = performance.now();
  const s = (now - bootStartedAt) / 1000;
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  if (shown) {
    const up = `up ${mm}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
    if (up !== lastRenderedUptime) {
      lastRenderedUptime = up;
      telUptime.textContent = up;
    }
    if (!usingGpuWorker && now - lastFpsAt >= 900) {
      setGpuLabel(`${renderMode} · ${frameCount} fps`);
      frameCount = 0;
      lastFpsAt = now;
    }
  } else {
    const ss = (s % 60).toFixed(1).padStart(4, "0");
    bootTimerEl.textContent = `${mm}:${ss}`;
    const up = `booting ${mm}:${ss}`;
    if (up !== lastRenderedUptime) {
      lastRenderedUptime = up;
      telUptime.textContent = up;
    }
    if (firstGpuFrameAt) {
      maybeRevealDesktop(renderMode, now);
    }
    // Gentle time-based progress creep during silent systemd/Hyprland init so progress never looks frozen
    if (vm && bootProgressPct >= 40 && bootProgressPct < 92) {
      const target = Math.min(92, 42 + Math.floor(s * 2.2));
      if (target > bootProgressPct) setProgress(target);
    }
  }
}

// ── Boot & cancel sequence ─────────────────────────────────────────
async function cancelBoot() {
  if (!bootAbort && !vm) return;
  log("boot cancelled by user");
  try { bootAbort?.abort("cancelled"); } catch {}
  const activeVm = vm;
  cleanupVm();
  setState("idle", "Ready");
  launcherEl.hidden = false;
  bootOverlay.hidden = true;
  disarmBoot();
  showStatus("Boot cancelled.");
  if (activeVm) {
    try { await activeVm.stop({ code: 0, reason: "cancelled by user" }); } catch {}
  }
}

async function boot() {
  if (vm || bootAbort) return;
  disarmBoot();
  launcherErr.hidden = true;
  showStatus("");
  launcherEl.hidden = true;
  bootOverlay.hidden = false;
  shown = false;
  firstGpuFrameAt = 0;
  lastRevealProbeAt = 0;
  bootProgressPct = 0;
  lastRenderedPct = -1;
  lastRenderedMeta = "";
  lastRenderedStage = "";
  lastRenderedStep = "";
  lastRenderedUptime = "";
  lastRenderedGpu = "";
  downloadedBytes = 0;
  bootStartedAt = performance.now();
  lastFpsAt = bootStartedAt;
  frameCount = 0;
  const controller = new AbortController();
  bootAbort = controller;
  const isCurrentBoot = () => bootAbort === controller && !controller.signal.aborted;

  setState("booting", "Booting");
  setStep("kernel");
  setProgress(3, "Downloading Linux 7.3.4 Wasm kernel…");
  timerId = setInterval(updateClock, 100);

  const worker = params.get("worker") !== "0" && crossOriginIsolated;
  const cpus = worker ? Number(cfgCpus.value || 8) : 1;
  const memoryMiB = Number(cfgMem.value || 4096);
  const [reqW, reqH] = parseRes(cfgRes?.value);
  displayW = reqW;
  displayH = reqH;
  telRes.textContent = `${displayW}×${displayH}`;
  gpuCostMs = 0;
  lastParkedMs = 0;
  lastParkedPresents = 0;
  workerFps = 0;

  try {
    if (canvasTransferred && gpuWorkerFailed) {
      throw new Error("The GPU worker is unavailable. Reload the page to reset the display.");
    }
    audio = createAudioOut({
      log,
      onChange: (st) => {
        if (isCurrentBoot()) btnAudio.setAttribute("aria-pressed", String(!audio?.muted && st !== "closed"));
      },
    });

    const isErofs = imageSource?.kind === "erofs";
    let useWorker = worker;
    let distroOpt;

    if (isErofs) {
      const erofsUrl = new URL("./distros/omarchy.erofs", location.href).href;
      let swServesErofs = false;
      try {
        const probe = await fetch(erofsUrl, { method: "HEAD", signal: controller.signal });
        swServesErofs = probe.ok || probe.status === 206;
      } catch {}

      if (swServesErofs) {
        distroOpt = erofsUrl;
      } else {
        log("[host] service worker not intercepting virtual EROFS — using direct chunked reader");
        useWorker = false;
        distroOpt = makeDirectChunkedDisk(imageSource.manifest, controller.signal);
      }
    } else {
      distroOpt = new URL("./distros/arch.ext4", location.href).href;
    }

    controller.signal.throwIfAborted();
    const effectiveCpus = useWorker ? cpus : 1;
    const disks = isErofs
      ? [{ kind: "data", template: "bundled", name: "omarchy-erofs-data" }]
      : [{ kind: "http", url: new URL("./disk/omarchy.img", location.href).href, persist: "omarchy-web-v2" }];

    // Route WebGL2 virgl through a dedicated GPU Worker when Worker mode + OffscreenCanvas are available.
    usingGpuWorker = !!(useWorker && gpuProfile.canWorkerGpu && !gpuWorkerFailed && !ctx);
    let glOpt = { forwarder: false, eager: true };
    if (usingGpuWorker) {
      const gw = ensureGpuWorker(displayW, displayH);
      const gpuChan = new MessageChannel();
      gw.postMessage(
        { t: "attach", port: gpuChan.port1, width: displayW, height: displayH, gpuTier: gpuProfile.tier },
        [gpuChan.port1],
      );
      glOpt = { forwarder: false, eager: true, gpuPort: gpuChan.port2 };
    } else if (!canvasTransferred) {
      canvas.width = displayW;
      canvas.height = displayH;
      ensureMainCtx();
    }

    let lastKernelLoaded = 0;
    const instance = await createKernel({
      worker: useWorker,
      cpus: effectiveCpus,
      memoryMiB,
      memoryFallbackMiB: [3072, 2048, 1536, 1024],
      signal: controller.signal,
      distro: distroOpt,
      disks,
      display: { width: displayW, height: displayH, dpi: 96 },
      sound: audio,
      gpu: true,
      gl: glOpt,
      onProgress: (p) => {
        if (!isCurrentBoot()) return;
        if (p.stage === "download" && p.loaded) {
          const delta = Math.max(0, p.loaded - lastKernelLoaded);
          lastKernelLoaded = p.loaded;
          downloadedBytes += delta;
          const pct = p.total ? 4 + (p.loaded / p.total) * 16 : 12;
          setProgress(pct, "Downloading Linux 7.3.4 Wasm kernel…");
        } else if (p.stage === "compile") {
          setProgress(22, "Compiling Linux 7.3.4 Wasm kernel…");
        } else if (p.stage === "memory") {
          setProgress(28, `Allocated ${p.mib} MiB guest memory (${effectiveCpus} vCPU)…`);
        } else if (p.stage === "start") {
          setStep("rootfs");
          setProgress(35, "Kernel started — mounting Arch Linux ARM…");
        }
      },
      log: (message) => { if (isCurrentBoot()) log(message); },
    });

    if (!isCurrentBoot()) {
      await instance.stop({ code: 0, reason: "cancelled by user" }).catch(() => {});
      return;
    }

    if (usingGpuWorker && !instance.gl) {
      Object.defineProperty(instance, "gl", {
        configurable: true,
        get() {
          return {
            get status() { return { ...workerGpuStatus }; },
            get stats() { return { streams: 0, clients: 0, opened: 0, gpu: { ...workerGpuStats } }; },
            gpu: {
              get scanout() { return workerScanout ? { ...workerScanout } : null; },
              get stats() { return { ...workerGpuStats }; },
            },
          };
        },
      });
    }

    vm = instance;
    window.vm = vm;
    btnStop.hidden = false;
    btnShot.hidden = false;
    btnAudio.hidden = false;

    // Pre-warm virgl.mjs + virgl.wasm + WebGL2 context in parallel while Linux boots
    // when running on the main-thread fallback path.
    if (!usingGpuWorker) vm.gl?.load?.().catch(() => {});

    const decoder = new TextDecoder();
    vm.onOutput((b) => {
      if (vm === instance) appendConsole(decoder.decode(b, { stream: true }));
    });

    vm.exited.then((r) => {
      if (vm !== instance) return;
      log(`guest exited: ${JSON.stringify(r)}`);
      cleanupVm();
      setState("idle", "Stopped");
      launcherEl.hidden = false;
      bootOverlay.hidden = true;
      disarmBoot();
      if (r.code !== 0 && r.kind !== "stopped") {
        showError(`Guest stopped unexpectedly (${r.kind}: ${r.reason}). Open Console to inspect.`);
      }
    });

    // Event-driven 3D frame scheduling: zero idle rAF callbacks when screen is static!
    if (usingGpuWorker) {
      eventDrivenGpu = true;
    } else if (vm.gl?.gpu) {
      eventDrivenGpu = true;
      vm.gl.gpu.onFrame = scheduleGpuPaint;
      scheduleGpuPaint();
    } else {
      eventDrivenGpu = false;
      rafId = requestAnimationFrame(paintOnce);
    }
  } catch (err) {
    if (!isCurrentBoot()) return;
    log(`boot failed: ${err?.stack ?? err}`);
    cleanupVm();
    launcherEl.hidden = false;
    bootOverlay.hidden = true;
    disarmBoot();
    showError(err?.message ?? String(err));
  }
}

function cleanupVm() {
  releaseAllGuestKeys();
  bootAbort?.abort();
  if (usingGpuWorker && gpuWorker) {
    gpuWorker.postMessage({ t: "reset" });
  } else if (vm?.gl?.gpu) {
    vm.gl.gpu.onFrame = undefined;
  }
  for (const resolve of pendingShots.values()) resolve(null);
  pendingShots.clear();
  cancelAnimationFrame(rafId);
  cancelAnimationFrame(consoleRafId);
  cancelAnimationFrame(pointerRafId);
  clearInterval(timerId);
  rafId = 0;
  consoleRafId = 0;
  pointerRafId = 0;
  pendingPointer = null;
  lastPointerSentAt = 0;
  gpuCostMs = 0;
  lastParkedMs = 0;
  lastParkedPresents = 0;
  workerFps = 0;
  workerScanout = null;
  usingGpuWorker = false;
  eventDrivenGpu = false;
  timerId = 0;
  bootAbort = null;
  vm = null;
  window.vm = null;
  shown = false;
  firstGpuFrameAt = 0;
  lastRevealProbeAt = 0;
  setCaptured(false);
  setSuperSticky(false);
  focusHint.hidden = true;
  btnStop.hidden = true;
  btnShot.hidden = true;
  btnAudio.hidden = true;
  canvas.classList.remove("captured");
  displayFrame.classList.remove("captured");
  telUptime.textContent = "standby";
  audio?.close().catch(() => {});
  audio = null;
}

// ── Keyboard & pointer passthrough (evdev) ─────────────────────────
// Host compositors (Hyprland/Omarchy, GNOME, Windows, macOS) intercept physical
// Super in windowed tabs, and Omarchy Dictation / Superwhisper also bind Right Alt
// and Ctrl+Alt+Space on many setups. We therefore:
// 1. Capture physical Super natively in Fullscreen via Keyboard Lock (Wayland
//    zwp_keyboard_shortcuts_inhibit_v1).
// 2. Map Alt / Right Alt (incl. AltGraph / ISO_Level3_Shift) and Ctrl+Alt to
//    Guest Super in windowed mode (configurable via the dock selector).
// 3. Auto-recapture focus on window focus & first keypress so blur from a host
//    shortcut never leaves the guest keyboard dead.
const KEY_LEFTMETA = 125;
const KEY_LEFTCTRL = 29;
const KEY_RIGHTCTRL = 97;
const KEY_LEFTALT = 56;
const KEY_RIGHTALT = 100;
const btnSuperSticky = document.getElementById("btn-super-sticky");

let inputCaptured = false;
let superSticky = false;
let keyboardLocked = false;
let superMode = cfgSuperKey?.value || "alt"; // "alt" (Left+Right Alt) | "ralt" (Right Alt only) | "native"
let ctrlAltMappedKey = 0;
let synthMetaKey = 0;
const heldMetaSources = new Set();
const downKeyMap = new Map();
const heldPointerButtons = new Set();

function updateSuperIndicator() {
  const held = heldMetaSources.size > 0 || synthMetaKey !== 0 || ctrlAltMappedKey !== 0;
  if (btnSuperSticky) btnSuperSticky.dataset.held = String(held);
}

function updateFullscreenUi() {
  const inFs = !!document.fullscreenElement;
  if (btnFullscreenLabel) {
    btnFullscreenLabel.textContent = inFs
      ? (keyboardLocked ? "Exit fullscreen · Super locked" : "Exit fullscreen")
      : "Fullscreen";
  }
  if (superHint) {
    superHint.innerHTML = inFs && keyboardLocked
      ? "Physical <kbd>Super</kbd> locked (hold <kbd>Esc</kbd> to exit)"
      : "Fullscreen captures real <kbd>Super</kbd>";
  }
}

async function lockKeyboard() {
  if (!document.fullscreenElement || !navigator.keyboard?.lock) {
    keyboardLocked = false;
    updateFullscreenUi();
    return;
  }
  try {
    await navigator.keyboard.lock();
    keyboardLocked = true;
  } catch {
    keyboardLocked = false;
  }
  updateFullscreenUi();
}

function unlockKeyboard() {
  try { navigator.keyboard?.unlock?.(); } catch {}
  keyboardLocked = false;
  updateFullscreenUi();
}

function releaseAllGuestKeys() {
  heldMetaSources.clear();
  downKeyMap.clear();
  ctrlAltMappedKey = 0;
  synthMetaKey = 0;
  vm?.evdev?.releaseAll();
  heldPointerButtons.clear();
  updateSuperIndicator();
}

function setCaptured(on) {
  inputCaptured = !!(on && shown && vm);
  canvas.classList.toggle("captured", inputCaptured);
  displayFrame.classList.toggle("captured", inputCaptured);
  focusHint.hidden = !shown || inputCaptured;
  if (inputCaptured) {
    canvas.focus({ preventScroll: true });
    audio?.resume();
    if (document.fullscreenElement && !keyboardLocked) {
      lockKeyboard();
    }
  } else {
    releaseAllGuestKeys();
  }
}

function setSuperSticky(on) {
  superSticky = !!on;
  if (btnSuperSticky) btnSuperSticky.setAttribute("aria-pressed", String(superSticky));
}

function sendChord(codes) {
  if (!vm?.evdev) return;
  const activeVm = vm;
  for (const c of codes) activeVm.evdev.key(c, true);
  setTimeout(() => {
    if (vm !== activeVm) return;
    for (let i = codes.length - 1; i >= 0; i--) activeVm.evdev.key(codes[i], false);
  }, 90);
  setCaptured(true);
}

const isPhysicalMeta = (e) =>
  e.code === "MetaLeft" || e.code === "MetaRight" || e.code === "OSLeft" || e.code === "OSRight"
  || e.key === "Meta" || e.key === "OS";
const isAltRight = (e) =>
  e.code === "AltRight" || e.key === "AltGraph" || (e.key === "Alt" && e.location === 2);
const isAltLeft = (e) =>
  e.code === "AltLeft" || (e.key === "Alt" && e.location === 1);

function isGuestSuperTrigger(e) {
  if (isPhysicalMeta(e)) return true;
  if (superMode === "alt") return isAltLeft(e) || isAltRight(e);
  if (superMode === "ralt") return isAltRight(e);
  return false;
}

function mapCode(e) {
  if (isGuestSuperTrigger(e)) return KEY_LEFTMETA;
  if (isAltRight(e)) return KEY_RIGHTALT;
  if (isAltLeft(e)) return KEY_LEFTALT;
  return domCodeToLinux(e.code);
}

function isTextControl(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "A" || el.isContentEditable;
}

function canCaptureKeys() {
  return !!(shown && vm?.evdev && consoleDrawer.hidden && !isTextControl(document.activeElement));
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (armed) { disarmBoot(); return; }
    if (!bootOverlay.hidden && !shown) { cancelBoot(); return; }
  }
  if (!canCaptureKeys()) return;
  if (!inputCaptured) setCaptured(true);

  const keyId = e.code || `${e.key}:${e.location}`;
  const k = mapCode(e);
  if (!k) return;

  const isModOnly = k === KEY_LEFTCTRL || k === KEY_RIGHTCTRL || k === KEY_LEFTALT || k === KEY_RIGHTALT || k === KEY_LEFTMETA;

  if (e.repeat && isModOnly) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  // One-shot sticky Super: wrap the next non-modifier keypress in guest Super
  if (superSticky && !isModOnly) {
    e.preventDefault();
    e.stopPropagation();
    setSuperSticky(false);
    sendChord([KEY_LEFTMETA, k]);
    return;
  }

  // Track Guest Super modifier presses (supports physical Super, Alt, Right Alt / AltGraph)
  if (k === KEY_LEFTMETA) {
    e.preventDefault();
    e.stopPropagation();
    const wasEmpty = heldMetaSources.size === 0;
    heldMetaSources.add(keyId);
    downKeyMap.set(keyId, KEY_LEFTMETA);
    if (wasEmpty) vm.evdev.key(KEY_LEFTMETA, true);
    updateSuperIndicator();
    return;
  }

  // Ctrl + Alt + <key> -> Guest Super + <key> (works across all modes)
  if (e.ctrlKey && e.altKey && !isModOnly) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) {
      vm.evdev.key(KEY_LEFTCTRL, false);
      vm.evdev.key(KEY_RIGHTCTRL, false);
      vm.evdev.key(KEY_LEFTALT, false);
      vm.evdev.key(KEY_LEFTMETA, true);
      vm.evdev.key(k, true);
      ctrlAltMappedKey = k;
      downKeyMap.set(keyId, k);
      updateSuperIndicator();
    }
    return;
  }

  // Fallback synthesis when host/IME swallowed bare AltRight/AltLeft/Meta keydown
  // but still reports the active modifier bit on the chord key!
  const implicitSuper = !isModOnly && heldMetaSources.size === 0 && (
    e.metaKey
    || (superMode !== "native" && e.getModifierState?.("AltGraph"))
    || (superMode === "alt" && e.altKey && !e.ctrlKey)
  );
  if (implicitSuper) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) {
      vm.evdev.key(KEY_LEFTALT, false);
      vm.evdev.key(KEY_RIGHTALT, false);
      vm.evdev.key(KEY_LEFTMETA, true);
      vm.evdev.key(k, true);
      synthMetaKey = k;
      downKeyMap.set(keyId, k);
      updateSuperIndicator();
    }
    return;
  }

  downKeyMap.set(keyId, k);
  vm.evdev.key(k, true);
  e.preventDefault();
  e.stopPropagation();
}, { capture: true });

window.addEventListener("keyup", (e) => {
  if (!vm?.evdev) return;
  const keyId = e.code || `${e.key}:${e.location}`;
  const tracked = downKeyMap.get(keyId);
  const k = tracked ?? mapCode(e);
  if (tracked !== undefined) downKeyMap.delete(keyId);

  if (!canCaptureKeys() && tracked === undefined && heldMetaSources.size === 0 && !ctrlAltMappedKey && !synthMetaKey) {
    return;
  }

  if (heldMetaSources.delete(keyId)) {
    if (heldMetaSources.size === 0 && !ctrlAltMappedKey && !synthMetaKey) {
      vm.evdev.key(KEY_LEFTMETA, false);
    }
    updateSuperIndicator();
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  if (ctrlAltMappedKey && (k === ctrlAltMappedKey || k === KEY_LEFTCTRL || k === KEY_RIGHTCTRL || k === KEY_LEFTALT || k === KEY_LEFTMETA)) {
    vm.evdev.key(ctrlAltMappedKey, false);
    if (heldMetaSources.size === 0) vm.evdev.key(KEY_LEFTMETA, false);
    ctrlAltMappedKey = 0;
    updateSuperIndicator();
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  if (synthMetaKey && (k === synthMetaKey || k === KEY_LEFTMETA || isAltRight(e) || isAltLeft(e) || isPhysicalMeta(e))) {
    vm.evdev.key(synthMetaKey, false);
    if (heldMetaSources.size === 0) vm.evdev.key(KEY_LEFTMETA, false);
    synthMetaKey = 0;
    updateSuperIndicator();
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  if (!k) return;
  vm.evdev.key(k, false);
  e.preventDefault();
  e.stopPropagation();
}, { capture: true });

window.addEventListener("blur", () => {
  setCaptured(false);
});
window.addEventListener("focus", () => {
  if (canCaptureKeys()) setCaptured(true);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    setCaptured(false);
  } else if (canCaptureKeys()) {
    setCaptured(true);
  }
});

// Cached canvas bounding box (zero getBoundingClientRect() layout checks on pointermove!)
let canvasRect = null;
function updateCanvasRect() {
  canvasRect = canvas.getBoundingClientRect();
}
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(updateCanvasRect).observe(canvas);
}
window.addEventListener("resize", updateCanvasRect, { passive: true });
document.addEventListener("fullscreenchange", () => {
  updateCanvasRect();
  if (document.fullscreenElement) {
    lockKeyboard();
    if (shown) setCaptured(true);
  } else {
    unlockKeyboard();
    if (canCaptureKeys()) setCaptured(true);
  }
});

cfgSuperKey?.addEventListener("change", () => {
  superMode = cfgSuperKey.value || "alt";
  releaseAllGuestKeys();
  cfgSuperKey.blur();
  if (shown) setCaptured(true);
});

displayFrame.addEventListener("pointerdown", () => {
  if (!shown) return;
  if (!consoleDrawer.hidden) toggleConsole(false);
  setCaptured(true);
});

const BTN = [0x110, 0x112, 0x111]; // left, middle, right
const pointerPos = (e) => {
  const r = canvasRect && canvasRect.width > 0 ? canvasRect : (canvasRect = canvas.getBoundingClientRect());
  return [
    Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
    Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
  ];
};

// Adaptive leading-edge + frame-coalesced pointer motion: delivers the initial
// movement with 0ms latency while pacing continuous motion only when the GPU is
// actually backpressured, so fast GPUs stay at 60fps and slow GPUs never backlog.
function pointerIntervalMs() {
  if (gpuCostMs < 14) return 6;
  return Math.min(28, Math.max(8, Math.round(gpuCostMs * 0.85)));
}
let pendingPointer = null;
let pointerRafId = 0;
let lastPointerSentAt = 0;
function flushPointerMove(force = false) {
  if (force && pointerRafId) cancelAnimationFrame(pointerRafId);
  pointerRafId = 0;
  if (!pendingPointer || !vm?.evdev) return;
  const now = performance.now();
  if (!force && gpuCostMs >= 14 && now - lastPointerSentAt < pointerIntervalMs()) {
    pointerRafId = requestAnimationFrame(() => flushPointerMove(false));
    return;
  }
  const [x, y] = pendingPointer;
  pendingPointer = null;
  lastPointerSentAt = now;
  vm.evdev.moveTo(x, y);
}

canvas.addEventListener("pointermove", (e) => {
  if (!shown || !vm?.evdev) return;
  const pos = pointerPos(e);
  const now = performance.now();
  if (!pointerRafId && now - lastPointerSentAt >= pointerIntervalMs()) {
    lastPointerSentAt = now;
    vm.evdev.moveTo(pos[0], pos[1]);
    return;
  }
  pendingPointer = pos;
  if (!pointerRafId) pointerRafId = requestAnimationFrame(() => flushPointerMove(false));
}, { passive: true });

canvas.addEventListener("pointerdown", (e) => {
  if (!shown) return;
  setCaptured(true);
  audio?.resume();
  if (pointerRafId) {
    cancelAnimationFrame(pointerRafId);
    pointerRafId = 0;
  }
  pendingPointer = null;
  lastPointerSentAt = performance.now();
  vm?.evdev?.moveTo(...pointerPos(e));
  canvas.setPointerCapture(e.pointerId);
  const button = BTN[e.button] ?? BTN[0];
  heldPointerButtons.add(button);
  vm?.evdev?.tabletButton(button, true);
});
canvas.addEventListener("pointerup", (e) => {
  if (!shown) return;
  flushPointerMove(true);
  const button = BTN[e.button] ?? BTN[0];
  heldPointerButtons.delete(button);
  vm?.evdev?.tabletButton(button, false);
});
function releaseGuestPointerButtons() {
  for (const button of heldPointerButtons) vm?.evdev?.tabletButton(button, false);
  heldPointerButtons.clear();
}
canvas.addEventListener("pointercancel", releaseGuestPointerButtons);
canvas.addEventListener("lostpointercapture", releaseGuestPointerButtons);
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("wheel", (e) => {
  if (!shown || !vm?.evdev) return;
  flushPointerMove(true);
  vm.evdev.tabletWheel(e.deltaY < 0 ? 1 : -1);
  e.preventDefault();
}, { passive: false });

btnSuperSticky?.addEventListener("click", () => {
  btnSuperSticky.blur();
  setSuperSticky(!superSticky);
  if (shown) setCaptured(true);
});
for (const btn of document.querySelectorAll("[data-chord]")) {
  btn.addEventListener("click", () => {
    btn.blur();
    const codes = btn.dataset.chord.split(",").map(Number).filter(Boolean);
    if (codes.length) sendChord(codes);
  });
}

// ── Chrome controls ────────────────────────────────────────────────
bootBtn.addEventListener("click", () => {
  if (bootBtn.disabled) return;
  if (!armed) armBoot();
  else boot();
});
disarmBtn.addEventListener("click", disarmBoot);
btnCancelBoot.addEventListener("click", cancelBoot);

btnStop.addEventListener("click", async () => {
  if (!vm) return;
  if (!shown) return cancelBoot();
  setState("booting", "Shutting down");
  const activeVm = vm;
  try {
    await activeVm.sync({ timeout: 5000 });
  } catch (err) {
    log(`disk sync failed: ${err?.message ?? err}`);
  }
  try { await activeVm.stop({ code: 0, reason: "user poweroff" }); } catch {}
});

btnAudio.addEventListener("click", () => {
  btnAudio.blur();
  if (!audio) return;
  audio.muted = !audio.muted;
  if (!audio.muted) audio.resume();
  btnAudio.setAttribute("aria-pressed", String(!audio.muted));
  if (shown) setCaptured(true);
});

function toggleConsole(open) {
  const next = open ?? consoleDrawer.hidden;
  consoleDrawer.hidden = !next;
  btnConsole.setAttribute("aria-expanded", String(next));
  if (next) {
    setCaptured(false);
    if (consoleDirty) {
      consoleDirty = false;
      consoleOut.textContent = consoleLines.join("\n");
    }
    consoleOut.scrollTop = consoleOut.scrollHeight;
    consoleInput.focus();
  } else {
    btnConsole.focus({ preventScroll: true });
  }
}
btnConsole.addEventListener("click", () => toggleConsole());
btnConsoleClose.addEventListener("click", () => toggleConsole(false));
btnConsoleClear.addEventListener("click", () => {
  consoleLines.length = 0;
  consoleDirty = false;
  consoleOut.textContent = "";
});

consoleForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const cmd = consoleInput.value;
  if (!vm || !cmd) return;
  vm.write(cmd + "\n");
  consoleInput.value = "";
});

btnFullscreen.addEventListener("click", async () => {
  btnFullscreen.blur();
  if (document.fullscreenElement) {
    unlockKeyboard();
    document.exitFullscreen().catch(() => {});
  } else {
    try {
      await displayFrame.requestFullscreen?.();
      await lockKeyboard();
    } catch {}
    if (shown) setCaptured(true);
  }
});

cfgRes?.addEventListener("change", () => {
  const [w, h] = parseRes(cfgRes.value);
  displayW = w;
  displayH = h;
  telRes.textContent = `${w}×${h}`;
});

function captureScreenBlob() {
  if (usingGpuWorker && gpuWorker) {
    return new Promise((resolve) => {
      const id = nextShotId++;
      const timer = setTimeout(() => {
        if (pendingShots.delete(id)) resolve(null);
      }, 3000);
      pendingShots.set(id, (blob) => {
        clearTimeout(timer);
        resolve(blob);
      });
      gpuWorker.postMessage({ t: "shot", id });
    });
  }
  return new Promise((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b || null));
    } catch {
      resolve(null);
    }
  });
}

window.shot = async (name = "shot.png") => {
  const b = await captureScreenBlob();
  if (!b) return false;
  if (IS_LOCAL_DEV) {
    await fetch(`./shot?name=${encodeURIComponent(name)}`, { method: "POST", body: b }).catch(() => {});
  }
  return true;
};

btnShot.addEventListener("click", async () => {
  btnShot.blur();
  const b = await captureScreenBlob();
  if (b) {
    if (IS_LOCAL_DEV) {
      await fetch("./shot?name=manual-shot.png", { method: "POST", body: b }).catch(() => {});
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(b);
    a.download = `omarchy-${Date.now()}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  if (shown) setCaptured(true);
});

if (params.get("debug") === "1") setInterval(() => window.shot("shot.png"), 10000);

// ── Startup ────────────────────────────────────────────────────────
try {
  const reloading = await ensureServiceWorker();
  if (!reloading) {
    await runPreflight();
    if (params.get("autoboot") === "1" && !bootBtn.disabled) {
      boot();
    }
  }
} catch (err) {
  bootBtn.disabled = true;
  showError(`Browser checks failed: ${err?.message ?? err}. Reload the page to try again.`);
}
