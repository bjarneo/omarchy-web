// Dedicated GPU Web Worker for Omarchy in a Tab.
// Runs virgl.wasm, WebGL2 rendering, fence polling, reveal probing, and
// zero-copy ImageBitmap presentation off the main thread over a direct
// MessagePort connected to the kernel worker.

const HDR = 24;
const FLAG_FENCE = 1;
const RENEW_RETRY_MS = 1000;
const RESTORE_WAIT_MS = 5000;

const GPU_CMD = {
  RESOURCE_UNREF: 258,
  SET_SCANOUT: 259,
  RESOURCE_FLUSH: 260,
  CTX_CREATE: 512,
  CTX_DESTROY: 513,
  CTX_ATTACH_RESOURCE: 514,
  CTX_DETACH_RESOURCE: 515,
  RESOURCE_CREATE_3D: 516,
  TRANSFER_TO_HOST_3D: 517,
  TRANSFER_FROM_HOST_3D: 518,
  SUBMIT_3D: 519,
};

const GPU_RESP = {
  ERR_UNSPEC: 4608,
};

const CMD_NAMES = new Map(Object.entries(GPU_CMD).map(([k, v]) => [v, k]));

const VIRGL_CAPSETS = Object.freeze([
  Object.freeze({ id: 1, version: 1, size: 308 }),
  Object.freeze({ id: 2, version: 2, size: 1408 }),
]);

const WEBGL_ATTRS = {
  alpha: false,
  depth: false,
  stencil: false,
  antialias: false,
  preserveDrawingBuffer: false,
  desynchronized: true,
  powerPreference: "high-performance",
};

function hdr(type, ctx, id) {
  const b = new Uint8Array(HDR + (type === GPU_CMD.CTX_CREATE ? 72 : 8));
  const dv = new DataView(b.buffer);
  dv.setUint32(0, type, true);
  dv.setUint32(16, ctx, true);
  if (id !== void 0) dv.setUint32(HDR, id, true);
  return b;
}

function resourceOf(dv) {
  switch (dv.getUint32(0, true)) {
    case GPU_CMD.TRANSFER_TO_HOST_3D:
    case GPU_CMD.TRANSFER_FROM_HOST_3D:
      return dv.byteLength >= 60 ? dv.getUint32(56, true) : 0;
    case GPU_CMD.SET_SCANOUT:
      return dv.byteLength >= 48 ? dv.getUint32(44, true) : 0;
    case GPU_CMD.RESOURCE_FLUSH:
      return dv.byteLength >= 44 ? dv.getUint32(40, true) : 0;
    case GPU_CMD.RESOURCE_CREATE_3D:
    case GPU_CMD.RESOURCE_UNREF:
    case GPU_CMD.CTX_ATTACH_RESOURCE:
    case GPU_CMD.CTX_DETACH_RESOURCE:
      return dv.byteLength >= 28 ? dv.getUint32(HDR, true) : 0;
    default:
      return 0;
  }
}

function webglName(gl) {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
}

function restored(gl, ms) {
  const canvas = gl.canvas;
  return new Promise((resolve) => {
    const ac = new AbortController();
    const end = (ok) => {
      ac.abort();
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => end(!gl.isContextLost()), ms);
    canvas.addEventListener("webglcontextlost", (e) => e.preventDefault(), { signal: ac.signal });
    canvas.addEventListener("webglcontextrestored", () => end(true), { signal: ac.signal });
  });
}

let virglUrl = "";
let gpuTier = "high";
let displayCanvas = null;
let displayCtx = null;
let displayKind = "";
let kernelPort = null;

let core = null;
let initData = null;
let loadPromise = null;
let failed = false;
let lost = false;
let queue = [];
let listening = null;

const contexts = new Set();
const resources = new Set();
const submitted = new Set();
const staleContexts = new Set();
const staleResources = new Set();
const idleContexts = new Set();

let scanout = null;
let hold = 0;
let holdPrev = 0;
let floor = 0;
let waits = [];
let polling = false;
let rounds = 0;
let wake = null;
let emaParkMs = 0;

let glErrorsSeen = 0;
let renewFailedAt = -Infinity;
let errorLogAt = -Infinity;
let errorsUnlogged = 0;

let revealed = false;
let firstFrameSent = false;
let lastProbeAt = 0;
let probeCanvas = null;
let probeCtx = null;

let frameCmdMs = 0;
let frameParkMs = 0;
let emaGpuCostMs = 0;
let fpsFrames = 0;
let lastStatsAt = 0;
let statsTimer = 0;

const stats = {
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

const status = {
  state: "idle",
  eager: true,
  loadMs: null,
  error: null,
  what: null,
  webgl: null,
  losses: 0,
  renewals: 0,
};

function log(msg) {
  self.postMessage({ t: "log", msg });
}

function clearDisplay() {
  if (!displayCtx) return;
  try {
    if (displayKind === "bitmaprenderer") {
      displayCtx.transferFromImageBitmap(null);
    } else {
      displayCtx.fillStyle = "#0d0f17";
      displayCtx.fillRect(0, 0, displayCanvas.width, displayCanvas.height);
    }
  } catch {}
}

async function loadGlCore(width, height) {
  const mod = await import(/* @vite-ignore */ virglUrl);
  const say = (s) => log(`[gl] virgl: ${s}`);
  const Module = await mod.default({ print: say, printErr: say });
  const glCanvas = new OffscreenCanvas(width || 1, height || 1);
  const gl = glCanvas.getContext("webgl2", WEBGL_ATTRS);
  if (!gl) {
    throw new Error('no WebGL2 context (OffscreenCanvas.getContext("webgl2") gave none)');
  }
  if (gl.isContextLost() && !(await restored(gl, RESTORE_WAIT_MS))) {
    throw new Error(`the new WebGL2 context was lost from the start and not restored within ${RESTORE_WAIT_MS / 1000} s`);
  }
  Module.virgl.init(gl);
  return { module: Module, gl, gpu: Module.virgl.gpu };
}

function attachCore(c) {
  core = c;
  glErrorsSeen = c.gpu.glErrors?.() ?? 0;
  listening?.abort();
  const ac = new AbortController();
  listening = ac;
  c.gl.canvas.addEventListener(
    "webglcontextlost",
    (e) => {
      e.preventDefault();
      if (core === c) loseContext();
    },
    { signal: ac.signal },
  );
}

function ensureLoaded(width, height) {
  if (loadPromise) return loadPromise;
  const t0 = performance.now();
  status.state = "loading";
  loadPromise = loadGlCore(width, height).then(
    (c) => {
      const capsets = [];
      for (const { id, version, size } of VIRGL_CAPSETS) {
        const cs = c.gpu.capset(id);
        if (!cs || cs.version !== version || cs.data.length !== size) {
          throw new Error(`capset ${id} mismatch`);
        }
        capsets.push({ id, version, data: cs.data });
      }
      const formats = new Uint32Array(512);
      for (let f = 0; f < formats.length; f++) formats[f] = c.gpu.format(f);
      initData = { capsets, formats };
      attachCore(c);

      status.loadMs = performance.now() - t0;
      status.state = "ready";
      status.error = null;
      status.what = `virglrenderer (wasm) on ${c.gl.getParameter(c.gl.VERSION)}`;
      status.webgl = webglName(c.gl);
      log(`[host] gl: renderer loaded in ${(status.loadMs / 1000).toFixed(2)} s (worker): ${status.what}; ${status.webgl}`);
      self.postMessage({
        t: "ready",
        what: status.what,
        webgl: status.webgl,
        loadMs: status.loadMs,
      });

      const q = queue ?? [];
      queue = null;
      for (const item of q) {
        const r = runCommand(item.req);
        item.done?.(r);
      }
      return initData;
    },
  ).catch(
    (e) => {
      failed = true;
      status.loadMs = performance.now() - t0;
      status.state = "failed";
      status.error = e?.message ?? String(e);
      stats.lastError = `no renderer: ${status.error}`;
      const q = queue ?? [];
      queue = null;
      for (const item of q) item.done?.({ code: GPU_RESP.ERR_UNSPEC });
      log(`[host] gl: worker renderer failed: ${status.error}`);
      self.postMessage({ t: "error", error: status.error });
      throw e;
    },
  );
  loadPromise.catch(() => {});
  return loadPromise;
}

function sendInitToKernel(port) {
  if (!port) return;
  if (initData) {
    port.postMessage({ t: "gpu-init", init: initData });
    return;
  }
  ensureLoaded(displayCanvas?.width || 1280, displayCanvas?.height || 720).then(
    (init) => {
      if (kernelPort === port) port.postMessage({ t: "gpu-init", init });
    },
    (e) => {
      if (kernelPort === port) port.postMessage({ t: "gpu-init", error: e?.message ?? String(e) });
    },
  );
}

function resetRenderer(clearCanvas = true) {
  if (queue) queue.length = 0;
  scanout = null;
  for (const w of waits) w.resolve();
  waits = [];
  polling = false;
  hold = 0;
  holdPrev = 0;
  floor = 0;
  emaParkMs = 0;
  frameCmdMs = 0;
  frameParkMs = 0;
  emaGpuCostMs = 0;
  fpsFrames = 0;
  revealed = false;
  firstFrameSent = false;
  lastProbeAt = 0;
  probeCanvas = null;
  probeCtx = null;
  staleContexts.clear();
  staleResources.clear();
  idleContexts.clear();
  submitted.clear();
  if (core && !lost) {
    for (const id of resources) core.gpu.command(hdr(GPU_CMD.RESOURCE_UNREF, 0, id));
    for (const ctx of contexts) core.gpu.command(hdr(GPU_CMD.CTX_DESTROY, ctx));
  }
  resources.clear();
  contexts.clear();
  if (clearCanvas) clearDisplay();
}

function loseContext() {
  if (lost) return;
  lost = true;
  stats.contextLost = true;
  stats.losses++;
  status.losses++;
  status.state = "lost";
  stats.lastError = "the WebGL2 context was lost";
  log("[gl] virtio-gpu: WebGL2 context lost in GPU worker; renewing on next GL context");
  hold = 0;
  holdPrev = 0;
  for (const w of waits) w.resolve();
  waits = [];
  polling = false;
  scanout = null;
  for (const ctx of contexts) (submitted.has(ctx) ? staleContexts : idleContexts).add(ctx);
  for (const id of resources) staleResources.add(id);
  contexts.clear();
  resources.clear();
  submitted.clear();
}

function handleStale(dv, type) {
  const ctx = dv.byteLength >= HDR ? dv.getUint32(16, true) : 0;
  const res = resourceOf(dv);
  const sc = !!ctx && staleContexts.has(ctx);
  const sr = !!res && staleResources.has(res);
  const ok = { code: 0 };
  switch (type) {
    case GPU_CMD.CTX_CREATE:
      staleContexts.delete(ctx);
      idleContexts.delete(ctx);
      if (!lost) return null;
      staleContexts.add(ctx);
      break;
    case GPU_CMD.CTX_DESTROY:
      if (!lost && !sc && !idleContexts.has(ctx)) return null;
      staleContexts.delete(ctx);
      idleContexts.delete(ctx);
      return ok;
    case GPU_CMD.RESOURCE_CREATE_3D:
      staleResources.delete(res);
      if (!lost) return null;
      staleResources.add(res);
      break;
    case GPU_CMD.RESOURCE_UNREF:
      if (!lost && !sr) return null;
      staleResources.delete(res);
      if (scanout?.resource === res) scanout = null;
      return ok;
    case GPU_CMD.CTX_DETACH_RESOURCE:
      return lost || sc || sr ? ok : null;
    case GPU_CMD.SET_SCANOUT:
    case GPU_CMD.RESOURCE_FLUSH:
      if (!lost && !sr) return null;
      if (type === GPU_CMD.SET_SCANOUT) scanout = null;
      return ok;
    case GPU_CMD.SUBMIT_3D:
      if (lost && idleContexts.delete(ctx)) staleContexts.add(ctx);
      if (!lost && !sc && !sr) return null;
      break;
    default:
      if (!lost && !sc && !sr) return null;
  }
  if (lost) {
    stats.errors++;
    return { code: GPU_RESP.ERR_UNSPEC };
  }
  return refused(dv, GPU_RESP.ERR_UNSPEC, `its ${sc ? "context" : "resource"} was in a lost WebGL2 context`, true);
}

function maybeRenew(req) {
  if (queue || !core) return;
  if (!lost && core.gl.isContextLost()) loseContext();
  if (!lost) return;
  const dv = new DataView(req.cmd.buffer, req.cmd.byteOffset, req.cmd.byteLength);
  if (dv.byteLength < HDR || dv.getUint32(0, true) !== GPU_CMD.CTX_CREATE || staleContexts.has(dv.getUint32(16, true))) return;
  if (performance.now() - renewFailedAt < RENEW_RETRY_MS) return;
  queue = [];
  log("[gl] virtio-gpu: creating replacement WebGL2 renderer in GPU worker");
  loadGlCore(displayCanvas?.width || 1280, displayCanvas?.height || 720).then(
    (c2) => {
      if (c2 === core || c2.gl.isContextLost()) {
        renewFailed(new Error("new WebGL2 context is lost"));
        return;
      }
      for (const { id, version, data } of initData.capsets) {
        const cs = c2.gpu.capset(id);
        if (!cs || cs.version !== version || cs.data.length !== data.length) {
          renewFailed(new Error(`capset ${id} differs after renewal`));
          return;
        }
      }
      attachCore(c2);
      lost = false;
      stats.contextLost = false;
      stats.renewals++;
      status.renewals++;
      status.state = "ready";
      stats.lastError = "";
      floor = 0;
      hold = 0;
      holdPrev = 0;
      for (const ctx of idleContexts) {
        if (!c2.gpu.command(hdr(GPU_CMD.CTX_CREATE, ctx))) contexts.add(ctx);
      }
      idleContexts.clear();
      log(`[gl] virtio-gpu: replacement renderer active (${stats.renewals})`);
      flushQueue();
    },
    (e) => renewFailed(e),
  );
}

function renewFailed(e) {
  renewFailedAt = performance.now();
  const why = e?.message ?? String(e);
  stats.lastError = `renewal failed: ${why}`;
  log(`[gl] virtio-gpu: renewal failed: ${why}`);
  flushQueue();
}

function flushQueue() {
  const q = queue ?? [];
  queue = null;
  for (const item of q) {
    const r = runCommand(item.req);
    item.done?.(r);
  }
}

function refused(dv, code, why, shouldLog) {
  const type = dv.getUint32(0, true);
  const ctx = dv.getUint32(16, true);
  const res =
    type === GPU_CMD.TRANSFER_TO_HOST_3D || type === GPU_CMD.TRANSFER_FROM_HOST_3D
      ? dv.getUint32(56, true)
      : type !== GPU_CMD.SUBMIT_3D && type !== GPU_CMD.CTX_CREATE && type !== GPU_CMD.CTX_DESTROY && dv.byteLength >= 28
        ? dv.getUint32(HDR, true)
        : 0;
  const name = CMD_NAMES.get(type) ?? `command 0x${type.toString(16)}`;
  stats.errors++;
  stats.lastError = `${name}${ctx ? ` ctx ${ctx}` : ""}${res ? ` resource ${res}` : ""}: 0x${code.toString(16)}, ${why}`;
  if (shouldLog) {
    const now = performance.now();
    if (now - errorLogAt >= 1000) {
      log(`[gl] virtio-gpu: ${stats.lastError}${errorsUnlogged ? ` (+${errorsUnlogged} more)` : ""}`);
      errorLogAt = now;
      errorsUnlogged = 0;
    } else {
      errorsUnlogged++;
    }
  }
  return { code };
}

function fenceDone(seq) {
  if (lost || !core) return true;
  return ((core.gpu.fencesDone() - seq) | 0) >= 0 || ((floor - seq) | 0) >= 0;
}

function schedulePoll() {
  const slow = gpuTier === "software" || emaParkMs >= 4;
  const fastRounds = slow ? 1 : 2;
  if (rounds++ < fastRounds) {
    if (!wake) {
      const ch = new MessageChannel();
      ch.port1.onmessage = pollWaits;
      wake = ch.port2;
    }
    wake.postMessage(0);
  } else {
    const delay = slow ? Math.min(6, Math.max(2, Math.round(emaParkMs * 0.25 || 3))) : 1;
    setTimeout(pollWaits, delay);
  }
}

function pollWaits() {
  const now = performance.now();
  while (waits.length && fenceDone(waits[0].need)) {
    const w = waits.shift();
    const dt = now - w.since;
    stats.parkedMs += dt;
    frameParkMs += dt;
    emaParkMs = emaParkMs ? emaParkMs * 0.8 + dt * 0.2 : dt;
    w.resolve();
  }
  polling = waits.length > 0;
  if (polling) schedulePoll();
}

function applyFence(type, reply) {
  stats.fenced++;
  if (type === GPU_CMD.TRANSFER_FROM_HOST_3D) {
    floor = core.gpu.fence();
    return reply;
  }
  const need = holdPrev;
  if (!need || (!waits.length && fenceDone(need))) return reply;
  stats.parks++;
  return new Promise((resolve) => {
    waits.push({
      need,
      since: performance.now(),
      resolve: () => resolve(reply),
    });
    if (!polling) {
      polling = true;
      rounds = 0;
      schedulePoll();
    }
  });
}

function checkRevealBitmap(bmp, now) {
  if (revealed || now - lastProbeAt < 250) return;
  lastProbeAt = now;
  try {
    if (!probeCanvas) {
      probeCanvas = new OffscreenCanvas(32, 18);
      probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true, alpha: false });
    }
    if (!probeCtx) {
      revealed = true;
      self.postMessage({ t: "desktop-live", width: scanout.width, height: scanout.height });
      return;
    }
    probeCtx.drawImage(bmp, 0, 0, 32, 18);
    const data = probeCtx.getImageData(0, 0, 32, 18).data;
    let lit = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] + data[i + 1] + data[i + 2] > 28) lit++;
    }
    if (lit >= 85) {
      revealed = true;
      probeCanvas = null;
      probeCtx = null;
      self.postMessage({ t: "desktop-live", width: scanout.width, height: scanout.height });
    }
  } catch {
    revealed = true;
    probeCanvas = null;
    probeCtx = null;
    self.postMessage({ t: "desktop-live", width: scanout.width, height: scanout.height });
  }
}

function presentScanout() {
  if (lost || !core || !scanout) return;
  const s = scanout;
  const glCanvas = core.gl.canvas;
  if (glCanvas.width !== s.width || glCanvas.height !== s.height) {
    glCanvas.width = s.width;
    glCanvas.height = s.height;
  }
  if (core.gpu.present(s.resource, s.x, s.y, s.width, s.height) < 0) {
    log(`[gl] virtio-gpu: cannot present resource ${s.resource}`);
    return;
  }
  holdPrev = hold;
  hold = core.gpu.fence();

  if (displayCanvas && displayCtx) {
    if (displayCanvas.width !== s.width || displayCanvas.height !== s.height) {
      displayCanvas.width = s.width;
      displayCanvas.height = s.height;
      self.postMessage({ t: "resize", width: s.width, height: s.height });
    }
    const bmp = typeof glCanvas.transferToImageBitmap === "function" ? glCanvas.transferToImageBitmap() : null;
    if (bmp) {
      const now = performance.now();
      if (!revealed) checkRevealBitmap(bmp, now);
      if (displayKind === "bitmaprenderer") {
        displayCtx.transferFromImageBitmap(bmp);
      } else {
        displayCtx.drawImage(bmp, 0, 0);
        bmp.close();
      }
    }
  }

  const gpuCost = frameCmdMs + frameParkMs;
  frameCmdMs = 0;
  frameParkMs = 0;
  emaGpuCostMs = emaGpuCostMs * 0.7 + gpuCost * 0.3;

  s.seq++;
  stats.presents++;
  fpsFrames++;

  if (!firstFrameSent) {
    firstFrameSent = true;
    self.postMessage({ t: "first-frame", width: s.width, height: s.height });
  }
}

function runCommand(req) {
  const t0 = performance.now();
  const c = core;
  const dv = new DataView(req.cmd.buffer, req.cmd.byteOffset, req.cmd.byteLength);
  const type = dv.getUint32(0, true);
  const fenced = (dv.getUint32(4, true) & FLAG_FENCE) !== 0;
  stats.commands++;
  if (!lost && c.gl.isContextLost()) loseContext();
  if (lost || staleContexts.size || staleResources.size || idleContexts.size) {
    const r = handleStale(dv, type);
    if (r) return r;
  }
  let code = 0;
  let data;
  switch (type) {
    case GPU_CMD.SET_SCANOUT: {
      const id = dv.getUint32(44, true);
      const w = dv.getUint32(32, true);
      const h = dv.getUint32(36, true);
      if (id && w && h) {
        const x = dv.getUint32(HDR, true);
        const y = dv.getUint32(28, true);
        if (!scanout || scanout.resource !== id || scanout.x !== x || scanout.y !== y || scanout.width !== w || scanout.height !== h) {
          scanout = { resource: id, x, y, width: w, height: h, seq: scanout?.seq ?? 0 };
        }
      } else {
        scanout = null;
      }
      break;
    }
    case GPU_CMD.RESOURCE_FLUSH:
      if (scanout?.resource === dv.getUint32(40, true)) presentScanout();
      break;
    case GPU_CMD.TRANSFER_FROM_HOST_3D: {
      const n = req.readLen ?? 0;
      code = c.gpu.command(req.cmd, c.gpu.buffer(n));
      if (!code) data = c.gpu.buffer(n).slice();
      stats.reads++;
      break;
    }
    default:
      if (type === GPU_CMD.SUBMIT_3D) submitted.add(dv.getUint32(16, true));
      code = c.gpu.command(req.cmd, req.data);
      if (type === GPU_CMD.SUBMIT_3D && c.gpu.glErrors) {
        const n = c.gpu.glErrors();
        stats.glErrors += (n - glErrorsSeen) >>> 0;
        glErrorsSeen = n;
      }
      if (!code) {
        if (type === GPU_CMD.RESOURCE_CREATE_3D) resources.add(dv.getUint32(HDR, true));
        else if (type === GPU_CMD.RESOURCE_UNREF) {
          const rid = dv.getUint32(HDR, true);
          resources.delete(rid);
          if (scanout?.resource === rid) scanout = null;
        } else if (type === GPU_CMD.CTX_CREATE) contexts.add(dv.getUint32(16, true));
        else if (type === GPU_CMD.CTX_DESTROY) {
          const cid = dv.getUint32(16, true);
          contexts.delete(cid);
          submitted.delete(cid);
        }
      }
  }
  if (type !== GPU_CMD.RESOURCE_FLUSH) frameCmdMs += performance.now() - t0;
  if (code) return refused(dv, code, "renderer refused command", true);
  if (!fenced) return { code, data };
  return applyFence(type, { code, data });
}

function handleKernelMessage(ev) {
  const m = ev.data;
  switch (m.t) {
    case "gpu": {
      maybeRenew(m.req);
      if (m.rid === void 0) {
        if (queue) queue.push({ req: m.req });
        else if (core) runCommand(m.req);
        break;
      }
      const rid = m.rid;
      const port = ev.target;
      const replyFn = (reply) => {
        if (kernelPort === port) {
          port.postMessage({ t: "gpu-reply", rid, reply }, reply.data ? [reply.data.buffer] : []);
        }
      };
      if (queue) {
        queue.push({
          req: m.req,
          done: (r) => {
            if (r instanceof Promise) r.then(replyFn);
            else replyFn(r);
          },
        });
      } else if (!core) {
        replyFn({ code: GPU_RESP.ERR_UNSPEC });
      } else {
        const res = runCommand(m.req);
        if (res instanceof Promise) res.then(replyFn);
        else replyFn(res);
      }
      break;
    }
    case "gpu-start":
      ensureLoaded(displayCanvas?.width || 1280, displayCanvas?.height || 720);
      break;
    case "gpu-reset":
      resetRenderer(false);
      break;
  }
}

function startStatsLoop() {
  if (statsTimer) return;
  lastStatsAt = performance.now();
  statsTimer = setInterval(() => {
    const now = performance.now();
    const dt = Math.max(1, now - lastStatsAt);
    const fps = Math.round((fpsFrames * 1000) / dt);
    fpsFrames = 0;
    lastStatsAt = now;
    if (kernelPort) {
      self.postMessage({
        t: "stats",
        fps,
        gpuCostMs: Math.round(emaGpuCostMs * 10) / 10,
        stats: { ...stats },
        status: { ...status },
        scanout: scanout ? { ...scanout } : null,
      });
    }
  }, 500);
}

async function captureScreenshot() {
  if (!core || lost || !scanout) return null;
  const s = scanout;
  const glCanvas = core.gl.canvas;
  if (glCanvas.width !== s.width || glCanvas.height !== s.height) {
    glCanvas.width = s.width;
    glCanvas.height = s.height;
  }
  if (core.gpu.present(s.resource, s.x, s.y, s.width, s.height) < 0) return null;
  const bmp = typeof glCanvas.transferToImageBitmap === "function" ? glCanvas.transferToImageBitmap() : null;
  if (!bmp) return null;
  try {
    const tmp = new OffscreenCanvas(s.width, s.height);
    const ctx = tmp.getContext("2d", { alpha: false });
    ctx.drawImage(bmp, 0, 0);
    return await tmp.convertToBlob({ type: "image/png" });
  } finally {
    bmp.close();
  }
}

self.onmessage = async (ev) => {
  const m = ev.data;
  switch (m.t) {
    case "init": {
      virglUrl = m.virglUrl;
      gpuTier = m.gpuTier || "high";
      displayCanvas = m.canvas;
      if (m.width && m.height) {
        displayCanvas.width = m.width;
        displayCanvas.height = m.height;
      }
      displayCtx = displayCanvas.getContext("bitmaprenderer", { alpha: false }) || displayCanvas.getContext("bitmaprenderer");
      if (displayCtx) {
        displayKind = "bitmaprenderer";
      } else {
        displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
        displayKind = "2d";
      }
      startStatsLoop();
      ensureLoaded(m.width || 1280, m.height || 720);
      break;
    }
    case "attach": {
      startStatsLoop();
      if (kernelPort) {
        kernelPort.onmessage = null;
        try { kernelPort.close(); } catch {}
      }
      resetRenderer(true);
      if (displayCanvas && m.width && m.height) {
        displayCanvas.width = m.width;
        displayCanvas.height = m.height;
      }
      if (m.gpuTier) gpuTier = m.gpuTier;
      kernelPort = m.port;
      kernelPort.onmessage = handleKernelMessage;
      sendInitToKernel(kernelPort);
      break;
    }
    case "reset": {
      clearInterval(statsTimer);
      statsTimer = 0;
      if (kernelPort) {
        kernelPort.onmessage = null;
        try { kernelPort.close(); } catch {}
        kernelPort = null;
      }
      resetRenderer(true);
      break;
    }
    case "reveal-done":
      revealed = true;
      probeCanvas = null;
      probeCtx = null;
      break;
    case "shot": {
      let blob = null;
      try {
        blob = await captureScreenshot();
      } catch {}
      self.postMessage({ t: "shot-reply", id: m.id, blob });
      break;
    }
  }
};
