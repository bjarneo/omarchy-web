// Service Worker for Omarchy in a Tab (GitHub Pages + local compatible):
// 1. Injects COOP/COEP/CORP headers so SharedArrayBuffer & 4-vCPU SMP work on GitHub Pages.
// 2. Serves virtual ./distros/omarchy.erofs (including HTTP Range requests) by stitching
//    <=45 MiB static chunks listed in ./distros/omarchy.manifest.json, with pipelined
//    multi-chunk fetching, automatic retries, and versioned 4 MiB Cache Storage blocks
//    for instant zero-network repeat boots.
// 3. Caches immutable .wasm / .woff2 runtime assets and batches download progress reports.

const MANIFEST_REL = "distros/omarchy.manifest.json";
const EROFS_CACHE_PREFIX = "omarchy-erofs-v1:";
const ASSET_CACHE_NAME = "omarchy-assets-v1";
const CACHE_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB aligned blocks in Cache Storage
const PROBE_SIZE = 256 * 1024;

let manifestCache = null;
let manifestPromise = null;
let erofsCachePromise = null;
let erofsCacheKey = "";
let probeHeadCache = null; // { etag, bytes: Uint8Array(256KiB) } to complete block 0 with prefetch

// ── Batched progress reporting (avoids thousands of clients.matchAll calls) ──
let pendingReportBytes = 0;
let pendingReportKind = "disk";
let reportTimer = 0;

function queueBytesReport(bytes, kind = "disk") {
  if (!bytes || bytes <= 0) return;
  pendingReportBytes += bytes;
  pendingReportKind = kind;
  if (!reportTimer) {
    reportTimer = setTimeout(flushBytesReport, 150);
  }
}

async function flushBytesReport() {
  reportTimer = 0;
  const bytes = pendingReportBytes;
  const kind = pendingReportKind;
  pendingReportBytes = 0;
  if (bytes <= 0) return;
  try {
    const clients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
    for (const c of clients) {
      c.postMessage({ type: "omarchy-download-bytes", bytes, kind });
    }
  } catch {}
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function withIsolationHeaders(response) {
  if (response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function openErofsCache(etag) {
  if (typeof caches === "undefined") return null;
  const name = EROFS_CACHE_PREFIX + (etag || "default");
  if (erofsCachePromise && erofsCacheKey === name) return erofsCachePromise;
  erofsCacheKey = name;
  erofsCachePromise = (async () => {
    try {
      // Purge stale EROFS cache versions in the background on deploy rollover
      const keys = await caches.keys();
      for (const k of keys) {
        if (k.startsWith(EROFS_CACHE_PREFIX) && k !== name) {
          caches.delete(k).catch(() => {});
        }
      }
      return await caches.open(name);
    } catch {
      return null;
    }
  })();
  return erofsCachePromise;
}

function blockCacheUrl(etag, blockIndex) {
  return new URL(`__erofs_blk/${encodeURIComponent(etag || "0")}/${blockIndex}`, self.registration.scope).href;
}

function probeCacheUrl(etag) {
  return new URL(`__erofs_probe/${encodeURIComponent(etag || "0")}`, self.registration.scope).href;
}

async function loadManifest(forceRefresh = false) {
  if (manifestCache && !forceRefresh) return manifestCache;
  if (manifestPromise && !forceRefresh) return manifestPromise;
  manifestPromise = (async () => {
    const url = new URL(MANIFEST_REL, self.registration.scope).href;
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) return manifestCache;
    const json = await res.json();
    if (json && json.mode === "chunked" && Array.isArray(json.chunks) && json.totalSize > 0) {
      manifestCache = json;
      return json;
    }
    return null;
  })().finally(() => {
    manifestPromise = null;
  });
  return manifestPromise;
}

async function fetchChunkWithRetry(chunkUrl, relStart, relEnd, signal) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(chunkUrl, {
        headers: { Range: `bytes=${relStart}-${relEnd}` },
        signal,
      });
      if (res.status === 200 || res.status === 206) return res;
      lastErr = new Error(`Chunk ${chunkUrl} HTTP ${res.status}`);
      await res.body?.cancel();
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  throw lastErr;
}

// Stream [rangeStart, rangeEnd] from static <=45 MiB chunks with 1-chunk lookahead pipelining,
// delivering Uint8Array pieces immediately via onPiece(u8).
async function streamNetworkRange(manifest, base, rangeStart, rangeEnd, signal, onPiece) {
  const { chunkSize, chunks, etag } = manifest;
  const ver = etag ? `?v=${encodeURIComponent(String(etag).replace(/"/g, ""))}` : "";
  const firstChunk = Math.floor(rangeStart / chunkSize);
  const lastChunk = Math.floor(rangeEnd / chunkSize);

  const startFetch = (idx) => {
    const cStart = idx * chunkSize;
    const relStart = idx === firstChunk ? rangeStart - cStart : 0;
    const relEnd = idx === lastChunk ? rangeEnd - cStart : chunkSize - 1;
    const url = new URL(chunks[idx] + ver, base).href;
    const promise = fetchChunkWithRetry(url, relStart, relEnd, signal);
    // A later chunk can fail before the current chunk finishes.
    promise.catch(() => {});
    return {
      relStart,
      relEnd,
      promise,
    };
  };

  let current = startFetch(firstChunk);
  for (let idx = firstChunk; idx <= lastChunk; idx++) {
    // Pipeline the next 45 MiB chunk fetch while streaming the current one
    const next = idx < lastChunk ? startFetch(idx + 1) : null;
    const { relStart, relEnd, promise } = current;
    current = next;

    const res = await promise;
    const expected = relEnd - relStart + 1;
    let received = 0;
    const deliver = async (piece) => {
      received += piece.byteLength;
      if (received > expected) throw new Error("Chunk response exceeds the requested length");
      await onPiece(piece);
    };
    const contentRange = res.headers.get("content-range");
    if (res.status === 206 && contentRange && !contentRange.startsWith(`bytes ${relStart}-${relEnd}/`)) {
      await res.body?.cancel();
      throw new Error("Unexpected chunk response range");
    }
    if (res.status === 200) {
      const full = new Uint8Array(await res.arrayBuffer());
      const slice = full.subarray(relStart, relEnd + 1);
      await deliver(slice);
    } else if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) await deliver(value);
        }
      } catch (e) {
        reader.cancel().catch(() => {});
        throw e;
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > 0) await deliver(buf);
    }
    if (received !== expected) throw new Error(`Truncated chunk response: expected ${expected} bytes, received ${received}`);
  }
}

async function putCacheBlock(cache, key, bytes) {
  if (!cache) return;
  try {
    await cache.put(
      key,
      new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes.byteLength),
        },
      }),
    );
  } catch {}
}

async function serveChunkedDisk(request, manifest) {
  const { totalSize, etag } = manifest;
  const base = new URL("distros/", self.registration.scope);
  const rangeHdr = request.headers.get("range");
  let start = 0;
  let end = totalSize - 1;
  let status = 200;

  if (rangeHdr) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHdr);
    if (!m) {
      return new Response("Invalid Range", { status: 416 });
    }
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), totalSize - 1) : totalSize - 1;
    if (start >= totalSize || start > end) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${totalSize}` },
      });
    }
    status = 206;
  }

  const length = end - start + 1;
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Content-Length": String(length),
    "ETag": etag || `"erofs-${totalSize}"`,
    "Cache-Control": "public, max-age=3600",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (status === 206) {
    headers.set("Content-Range", `bytes ${start}-${end}/${totalSize}`);
  }
  if (request.method === "HEAD") {
    return new Response(null, { status, headers });
  }

  const cache = await openErofsCache(etag);

  // Fast path: 256 KiB header probe (bytes=0-262143)
  if (cache && start === 0 && length === Math.min(PROBE_SIZE, totalSize)) {
    const pKey = probeCacheUrl(etag);
    const cached = await cache.match(pKey).catch(() => null);
    if (cached) {
      const buf = new Uint8Array(await cached.arrayBuffer());
      if (buf.byteLength === length) {
        probeHeadCache = { etag, bytes: buf };
        queueBytesReport(buf.byteLength, "cache");
        return new Response(buf, { status, headers });
      }
    }
    // Check block 0 cache too (if full 4 MiB block 0 was cached)
    const b0 = await cache.match(blockCacheUrl(etag, 0)).catch(() => null);
    if (b0) {
      const full0 = new Uint8Array(await b0.arrayBuffer());
      if (full0.byteLength >= length) {
        const sub = full0.slice(0, length);
        probeHeadCache = { etag, bytes: sub };
        queueBytesReport(sub.byteLength, "cache");
        return new Response(sub, { status, headers });
      }
    }
  }

  const firstBlk = Math.floor(start / CACHE_BLOCK_SIZE);
  const lastBlk = Math.floor(end / CACHE_BLOCK_SIZE);

  const abort = new AbortController();
  let resume = null;
  let cancelled = false;
  const onAbort = () => {
    abort.abort(request.signal.reason);
    resume?.();
  };
  request.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal.aborted) onAbort();

  const stream = new ReadableStream({
    start(controller) {
      const enqueue = async (piece) => {
        abort.signal.throwIfAborted();
        controller.enqueue(piece);
        if (controller.desiredSize <= 0) {
          await new Promise((resolve) => { resume = resolve; });
          resume = null;
          abort.signal.throwIfAborted();
        }
      };
      const pump = async () => {
        try {
          // Check which 4 MiB blocks already live in Cache Storage
          const hits = new Map();
          if (cache) {
            const checks = [];
            for (let b = firstBlk; b <= lastBlk; b++) {
              checks.push(
                cache.match(blockCacheUrl(etag, b)).then((res) => {
                  if (res) hits.set(b, res);
                }).catch(() => {}),
              );
            }
            await Promise.all(checks);
          }

          // Stream a cache miss and persist each complete 4 MiB block.
          const streamMiss = async (mStart, mEnd) => {
            let pos = mStart;
            const isProbe = mStart === 0 && (mEnd - mStart + 1) === Math.min(PROBE_SIZE, totalSize);
            let probeAcc = isProbe ? new Uint8Array(mEnd - mStart + 1) : null;
            let probeFill = 0;

            // Active 4 MiB block accumulator for cache persistence
            let accBlk = -1;
            let accBuf = null;
            let accFill = 0;
            let accExpected = 0;

            // Combine the probe with the next range to complete block 0.
            if (cache && mStart === PROBE_SIZE && probeHeadCache?.etag === etag && probeHeadCache.bytes.byteLength === PROBE_SIZE) {
              const blk0End = Math.min(totalSize, CACHE_BLOCK_SIZE) - 1;
              if (mEnd >= blk0End) {
                accBlk = 0;
                accExpected = blk0End + 1;
                accBuf = new Uint8Array(accExpected);
                accBuf.set(probeHeadCache.bytes, 0);
                accFill = PROBE_SIZE;
              }
            }

            await streamNetworkRange(manifest, base, mStart, mEnd, abort.signal, async (piece) => {
              await enqueue(piece);
              queueBytesReport(piece.byteLength, "disk");

              if (probeAcc) {
                probeAcc.set(piece, probeFill);
                probeFill += piece.byteLength;
              }

              if (cache) {
                let off = 0;
                while (off < piece.byteLength) {
                  const curByte = pos + off;
                  const b = Math.floor(curByte / CACHE_BLOCK_SIZE);
                  const bStart = b * CACHE_BLOCK_SIZE;
                  const bEnd = Math.min(totalSize, bStart + CACHE_BLOCK_SIZE) - 1;
                  const bLen = bEnd - bStart + 1;

                  if (accBlk !== b) {
                    // Accumulate only blocks that the range covers in full.
                    if (curByte === bStart && mEnd >= bEnd) {
                      accBlk = b;
                      accExpected = bLen;
                      accBuf = new Uint8Array(bLen);
                      accFill = 0;
                    } else {
                      accBlk = -1;
                      accBuf = null;
                      const toNext = bEnd - curByte + 1;
                      off += Math.min(piece.byteLength - off, toNext);
                      continue;
                    }
                  }

                  const take = Math.min(piece.byteLength - off, accExpected - accFill);
                  accBuf.set(piece.subarray(off, off + take), accFill);
                  accFill += take;
                  off += take;

                  if (accFill === accExpected) {
                    const finishedBlk = accBlk;
                    const finishedBuf = accBuf;
                    accBlk = -1;
                    accBuf = null;
                    await putCacheBlock(cache, blockCacheUrl(etag, finishedBlk), finishedBuf);
                  }
                }
              }

              pos += piece.byteLength;
            });

            if (probeAcc && probeFill === probeAcc.byteLength) {
              probeHeadCache = { etag, bytes: probeAcc };
              await putCacheBlock(cache, probeCacheUrl(etag), probeAcc);
            }
          };

          // Combine adjacent cache misses into one network stream.
          let missStart = -1;
          let missEnd = -1;
          const flushMiss = async () => {
            if (missStart >= 0) {
              const s = missStart;
              const e = missEnd;
              missStart = -1;
              missEnd = -1;
              await streamMiss(s, e);
            }
          };

          for (let b = firstBlk; b <= lastBlk; b++) {
            const bStart = b * CACHE_BLOCK_SIZE;
            const bEnd = Math.min(totalSize, bStart + CACHE_BLOCK_SIZE) - 1;
            const needStart = Math.max(start, bStart);
            const needEnd = Math.min(end, bEnd);
            const hit = hits.get(b);

            if (hit) {
              await flushMiss();
              const full = new Uint8Array(await hit.arrayBuffer());
              const expectedLen = bEnd - bStart + 1;
              if (full.byteLength === expectedLen) {
                const slice = (needStart === bStart && needEnd === bEnd)
                  ? full
                  : full.subarray(needStart - bStart, needEnd - bStart + 1);
                await enqueue(slice);
                queueBytesReport(slice.byteLength, "cache");
                continue;
              }
            }

            if (missStart < 0) missStart = needStart;
            missEnd = needEnd;
          }
          await flushMiss();
          controller.close();
          flushBytesReport();
        } catch (err) {
          if (!cancelled) controller.error(err);
        } finally {
          request.signal.removeEventListener("abort", onAbort);
          abort.abort();
        }
      };
      void pump();
    },
    pull() { resume?.(); },
    cancel(reason) {
      cancelled = true;
      abort.abort(reason);
      request.signal.removeEventListener("abort", onAbort);
      resume?.();
    },
  }, { highWaterMark: 256 * 1024, size: (piece) => piece.byteLength });

  return new Response(stream, { status, headers });
}

async function fetchWithAssetCache(request, isWasm, trackBg) {
  if (typeof caches === "undefined") {
    const res = await fetch(request);
    if (isWasm) {
      const len = Number(res.headers.get("content-length") || 0);
      if (len > 0) queueBytesReport(len, "wasm");
    }
    return withIsolationHeaders(res);
  }
  let cache = null;
  try {
    if (isWasm) {
      const manifest = await loadManifest().catch(() => null);
      // The runtime can change without a new disk image.
      // Unversioned Wasm must use HTTP revalidation, not an old Cache Storage entry.
      if (manifest?.runtimeVersion) cache = await caches.open(`${ASSET_CACHE_NAME}:${manifest.runtimeVersion}`);
    } else {
      cache = await caches.open(ASSET_CACHE_NAME);
    }
    if (cache) {
      const cached = await cache.match(request.url);
      if (cached) return withIsolationHeaders(cached);
    }
  } catch {}

  const res = await fetch(request);
  if (res.ok) {
    const len = Number(res.headers.get("content-length") || 0);
    if (isWasm && len > 0) queueBytesReport(len, "wasm");
    if (cache) {
      try {
        const clone = res.clone();
        trackBg(cache.put(request.url, clone).catch(() => {}));
      } catch {}
    }
  }
  return withIsolationHeaders(res);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // On top-level HTML navigation, clear in-memory manifestCache so new deploys are picked up immediately
  if (req.mode === "navigate") {
    manifestCache = null;
    event.respondWith(fetch(req).then(withIsolationHeaders));
    return;
  }

  if (url.pathname.endsWith("/distros/omarchy.erofs") && (req.method === "GET" || req.method === "HEAD")) {
    event.respondWith((async () => {
      const manifest = await loadManifest().catch(() => null);
      if (manifest) return serveChunkedDisk(req, manifest);
      const res = await fetch(req);
      return withIsolationHeaders(res);
    })());
    return;
  }

  if (req.method === "GET" && (url.pathname.endsWith(".wasm") || url.pathname.endsWith(".woff2"))) {
    const bg = [];
    const resPromise = fetchWithAssetCache(req, url.pathname.endsWith(".wasm"), (p) => bg.push(p));
    event.respondWith(resPromise);
    event.waitUntil(resPromise.then(() => Promise.allSettled(bg)));
    return;
  }

  if ((url.pathname.endsWith(".ext4") || url.pathname.endsWith(".img")) && req.method === "GET") {
    event.respondWith((async () => {
      const res = await fetch(req);
      const len = Number(res.headers.get("content-length") || 0);
      if (len > 0) queueBytesReport(len, "disk");
      return withIsolationHeaders(res);
    })());
    return;
  }

  event.respondWith(fetch(req).then(withIsolationHeaders));
});
