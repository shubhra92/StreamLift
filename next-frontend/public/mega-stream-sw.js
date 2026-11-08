/* eslint-disable no-undef */
/**
 * Cloud-media service worker.
 *
 * The media element asks for /__mega-stream/<watchItemId>. This worker looks up
 * the item registered by the page, fetches only the requested byte range from
 * the provider, decrypts it with megajs, and returns a normal 206 response.
 *
 * Playback is served from a per-file block cache. Blocks are 4 MB, absolute and
 * 16-byte aligned, so MEGA's AES-CTR stream can decrypt each one independently.
 * At most four blocks are fetched at once (the same parallelism the download
 * button uses), and a time-based read-ahead window is kept in front of the
 * playhead so sustained playback no longer runs on a single connection. The
 * window is sized from the file's bitrate (size ÷ duration), with a 48 MB floor
 * and a hard memory ceiling, so low- and high-bitrate files both get a useful
 * amount of buffer without delaying the first frame.
 *
 * Media bytes never pass through the Next.js server.
 */

const STREAM_PREFIX = "/__mega-stream/";
const MEGA_VENDOR = "/vendor/megajs.browser-umd.js";
const MEGA_API_GATEWAY = `${self.location.origin}/api/cloud/mega-gateway/`;
const HEAD_PROBE_BYTES = 64;
const HEAD_PROBE_TIMEOUT_MS = 15_000;

/** Absolute block size for the read cache. Keep it a multiple of 128 KB. */
const BLOCK_BYTES = 4 * 1024 * 1024;
/** Concurrent block fetches per session (mirrors the download button). */
const PARALLEL_BLOCKS = 4;
/**
 * Default read-ahead target ("Auto" in the player). Expressed in seconds so a
 * high-bitrate file gets the same playback runway as a small one.
 */
const DEFAULT_LOOKAHEAD_SECONDS = 90;
/** Floor that keeps low-bitrate files at roughly the old 1–2 minute window. */
const MIN_LOOKAHEAD_BYTES = 48 * 1024 * 1024;
/** Hard ceiling for one session's block cache. */
const MAX_SESSION_CACHE_BYTES = 256 * 1024 * 1024;
/** Hard ceiling for every session's block cache combined. */
const MAX_GLOBAL_CACHE_BYTES = 512 * 1024 * 1024;
/** Recently played bytes kept behind the playhead so small re-reads are free. */
const KEEP_BEHIND_BYTES = 8 * 1024 * 1024;
/** Concurrent MEGA connections across every session. */
const MAX_GLOBAL_CONNECTIONS = 6;
/** Sessions kept alive at once; the least recently used one is evicted. */
const MAX_SESSIONS = 3;
/** A block that takes longer than this is treated as stalled. */
const BLOCK_TIMEOUT_MS = 120_000;
/** Sessions with no request for this long are torn down. */
const IDLE_TEARDOWN_MS = 120_000;
const REAPER_INTERVAL_MS = 30_000;

const DEBUG = false;
/** How long a resolved MEGA download URL is reused before asking for a new one. */
const DOWNLOAD_URL_TTL_MS = 10 * 60_000;

const MIME_TYPES = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  vtt: "text/vtt",
};

importScripts(MEGA_VENDOR);

const Mega =
  self.mega || (typeof mega !== "undefined" ? mega : null); // eslint-disable-line no-use-before-define

/** id -> { provider, playbackMode, sourceUrl, name, size, mimeType, subtitles } */
const streams = new Map();
/** sourceUrl -> StreamSession */
const sessions = new Map();
/** sourceUrl -> Promise<File> */
const attributeCache = new Map();
/** sourceUrl -> Promise<{ ok: boolean, reason: string | null }> */
const integrityCache = new Map();
let megaApi = null;

// ---------------------------------------------------------------------------
// Global connection limiter
// ---------------------------------------------------------------------------

let activeConnections = 0;
/** @type {Array<{ resolve: () => void, reject: (error: Error) => void, signal?: AbortSignal, onAbort?: () => void }>} */
const slotWaiters = [];
/** Requests the media element is waiting for jump ahead of prefetch. */
const priorityWaiters = [];

function abortError() {
  return new DOMException("Aborted", "AbortError");
}

function acquireSlot(signal, priority) {
  if (signal?.aborted) return Promise.reject(abortError());
  if (activeConnections < MAX_GLOBAL_CONNECTIONS) {
    activeConnections += 1;
    return Promise.resolve();
  }
  const queue = priority ? priorityWaiters : slotWaiters;
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, onAbort: null };
    if (signal) {
      waiter.onAbort = () => {
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        reject(abortError());
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    queue.push(waiter);
  });
}

function releaseSlot() {
  const waiter = priorityWaiters.shift() || slotWaiters.shift();
  if (!waiter) {
    activeConnections = Math.max(0, activeConnections - 1);
    return;
  }
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener("abort", waiter.onAbort);
  }
  // The freed slot is handed straight to the next waiter.
  waiter.resolve();
}

/**
 * MEGA's `a:g` call returns a temporary storage URL for a file. megajs runs it
 * for every `file.download()`, which means one round-trip through the Next.js
 * gateway per 4 MB block. Those URLs stay valid for a while, so cache them per
 * file and feed the cached response back into megajs. The media bytes still
 * come straight from MEGA.
 *
 * Keeping megajs's own `download()` means its AES-CTR decryption and range
 * handling stay untouched.
 */
const downloadUrlCache = new Map(); // fileKey -> { url, size, expiresAt }
const downloadUrlInflight = new Map(); // fileKey -> Promise<{ g, s }>
let downloadUrlGeneration = 0;

function downloadRequestKey(request) {
  const id = request.n || request.p || "";
  const query = request._querystring?.n || "";
  return `${request.ssl || 0}:${id}:${query}`;
}

function clearDownloadUrls() {
  // Bump the generation so responses from requests started before the clear
  // cannot repopulate the cache with the URL we are trying to replace.
  downloadUrlGeneration += 1;
  downloadUrlCache.clear();
  downloadUrlInflight.clear();
}

function installDownloadUrlCache(api) {
  if (api.__streamliftDownloadCache) return;
  api.__streamliftDownloadCache = true;

  const original = api.request.bind(api);
  api.request = function requestWithCachedDownloadUrl(request, callback, retryCount = 0) {
    // megajs retries hashcash (-3) responses through this same method. Let
    // those go straight through, otherwise a retry could wait on the in-flight
    // promise it is supposed to resolve.
    if (retryCount) return original(request, callback, retryCount);

    const isDownloadUrlRequest =
      request && request.a === "g" && request.g === 1 && typeof callback === "function";
    if (!isDownloadUrlRequest) return original(request, callback);

    const key = downloadRequestKey(request);
    const cached = downloadUrlCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      queueMicrotask(() => callback(null, { g: cached.url, s: cached.size }));
      return undefined;
    }

    let inflight = downloadUrlInflight.get(key);
    if (!inflight) {
      const generation = downloadUrlGeneration;
      inflight = new Promise((resolve, reject) => {
        try {
          original(request, (error, response) => {
            if (error) reject(error);
            else resolve(response);
          });
        } catch (error) {
          reject(error);
        }
      }).then((response) => {
        if (
          generation === downloadUrlGeneration &&
          response &&
          typeof response.g === "string" &&
          response.g.startsWith("http")
        ) {
          downloadUrlCache.set(key, {
            url: response.g,
            size: response.s,
            expiresAt: Date.now() + DOWNLOAD_URL_TTL_MS,
          });
        }
        return response;
      });
      downloadUrlInflight.set(key, inflight);
      inflight
        .catch(() => {
          /* the real result is delivered below */
        })
        .finally(() => {
          if (downloadUrlInflight.get(key) === inflight) {
            downloadUrlInflight.delete(key);
          }
        });
    }

    inflight.then(
      (response) => callback(null, response),
      (error) => callback(error),
    );
    return undefined;
  };
}

/**
 * Route megajs's JSON API calls through our same-origin gateway so browsers
 * that add non-safelisted cache headers never have to pass a CORS preflight.
 * media bytes still come straight from MEGA's storage hosts.
 */
function getMegaApi() {
  if (!Mega || !Mega.API) return null;
  if (!megaApi) {
    megaApi = new Mega.API(false, { gateway: MEGA_API_GATEWAY });
    installDownloadUrlCache(megaApi);
  }
  return megaApi;
}

// megajs destroy() may leave an uncaught "aborted" rejection behind. It is
// expected when a media request is cancelled, so keep it out of the console.
self.addEventListener("unhandledrejection", (event) => {
  const message = String(event?.reason?.message ?? event?.reason ?? "");
  if (/aborted/i.test(message)) event.preventDefault();
});

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;

  if (data.type === "register-watch-stream") {
    if (typeof data.id !== "string" || typeof data.sourceUrl !== "string") return;
    streams.set(data.id, {
      provider: data.provider || "mega",
      playbackMode: data.playbackMode || "mega-share",
      sourceUrl: data.sourceUrl,
      name: data.name || "media",
      size: typeof data.size === "number" ? data.size : 0,
      mimeType: typeof data.mimeType === "string" ? data.mimeType : "",
      subtitles: Array.isArray(data.subtitles) ? data.subtitles : [],
      lookaheadSeconds: clampLookaheadSeconds(data.preBufferSeconds),
      durationSeconds:
        typeof data.durationSeconds === "number" && data.durationSeconds > 0
          ? data.durationSeconds
          : 0,
    });
    event.ports[0]?.postMessage({ type: "watch-stream-registered", id: data.id });
    return;
  }

  if (data.type === "unregister-watch-stream" && typeof data.id === "string") {
    const meta = streams.get(data.id);
    streams.delete(data.id);
    if (meta) {
      dropSession(meta.sourceUrl);
      attributeCache.delete(meta.sourceUrl);
      integrityCache.delete(meta.sourceUrl);
    }
    return;
  }

  if (data.type === "set-stream-prebuffer" && typeof data.id === "string") {
    applyStreamConfig(data.id, { preBufferSeconds: data.seconds });
    return;
  }

  if (data.type === "set-stream-duration" && typeof data.id === "string") {
    applyStreamConfig(data.id, { durationSeconds: data.duration });
  }
});

self.addEventListener("fetch", (event) => {
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(STREAM_PREFIX)) return;

  const parts = url.pathname.slice(STREAM_PREFIX.length).split("/");
  const id = decodeURIComponent(parts[0] || "");
  const section = parts[1] || "";
  if (section === "subs") {
    event.respondWith(handleSubtitle(event.request, id, parts[2] || ""));
    return;
  }
  event.respondWith(handleStream(event.request, id));
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function debugLog(...args) {
  if (DEBUG) {
    // eslint-disable-next-line no-console
    console.debug("[mega-stream]", ...args);
  }
}

function clampLookaheadSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_LOOKAHEAD_SECONDS;
  return Math.min(600, Math.max(15, seconds));
}

/** Estimated playback bytes per second, or 0 until the duration is known. */
function bitrateBytesPerSecond(session) {
  if (!(session.durationSeconds > 0) || !(session.size > 0)) return 0;
  return session.size / session.durationSeconds;
}

/**
 * Read-ahead window in bytes. Time-based once the bitrate is known, with a
 * 48 MB floor for low-bitrate files and a hard per-session memory ceiling.
 */
function lookaheadBytesFor(session) {
  const maxLookahead = Math.max(
    BLOCK_BYTES,
    MAX_SESSION_CACHE_BYTES - KEEP_BEHIND_BYTES - BLOCK_BYTES,
  );
  const wanted = bitrateBytesPerSecond(session) * session.lookaheadSeconds;
  return Math.min(maxLookahead, Math.max(MIN_LOOKAHEAD_BYTES, wanted));
}

function cacheBudgetFor(session) {
  return lookaheadBytesFor(session) + KEEP_BEHIND_BYTES + BLOCK_BYTES;
}

/** Re-apply a Watch item's duration/prebuffer config to its live session. */
function applyStreamConfig(id, config) {
  const meta = streams.get(id);
  if (!meta) return;

  if (Object.prototype.hasOwnProperty.call(config, "preBufferSeconds")) {
    const requested = Number(config.preBufferSeconds);
    if (Number.isFinite(requested) && requested > 0) {
      meta.lookaheadSeconds = clampLookaheadSeconds(requested);
    }
  }

  if (Object.prototype.hasOwnProperty.call(config, "durationSeconds")) {
    const requested = Number(config.durationSeconds);
    if (Number.isFinite(requested) && requested > 0) {
      meta.durationSeconds = requested;
    }
  }

  const session = sessions.get(meta.sourceUrl);
  if (!session || session.closed) return;
  session.lookaheadSeconds = clampLookaheadSeconds(meta.lookaheadSeconds);
  session.durationSeconds = meta.durationSeconds > 0 ? meta.durationSeconds : 0;
  session.cacheBudgetBytes = cacheBudgetFor(session);
  evictBlocks(session, null);
  schedulePrefetch(session);
}

function getSession(meta, file, size) {
  const key = meta.sourceUrl;
  const existing = sessions.get(key);
  if (existing && !existing.closed) {
    existing.lastAccessAt = Date.now();
    return existing;
  }

  if (sessions.size >= MAX_SESSIONS) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [candidateKey, session] of sessions) {
      if (session.lastAccessAt < oldestAt) {
        oldestAt = session.lastAccessAt;
        oldestKey = candidateKey;
      }
    }
    if (oldestKey !== null) dropSession(oldestKey);
  }

  const session = {
    key,
    file,
    size,
    blocks: new Map(),
    lru: [],
    cachedBytes: 0,
    playhead: 0,
    lastAccessAt: Date.now(),
    closed: false,
    prefetching: false,
    prefetchPending: false,
    failedUntil: 0,
    controller: new AbortController(),
    lookaheadSeconds: clampLookaheadSeconds(meta.lookaheadSeconds),
    durationSeconds:
      typeof meta.durationSeconds === "number" && meta.durationSeconds > 0
        ? meta.durationSeconds
        : 0,
    cacheBudgetBytes: 0,
  };
  session.cacheBudgetBytes = cacheBudgetFor(session);
  sessions.set(key, session);
  debugLog("session opened", key, size);
  return session;
}

function dropSession(key) {
  const session = sessions.get(key);
  if (!session) return;
  session.closed = true;
  try {
    session.controller.abort();
  } catch {
    /* already aborted */
  }
  session.blocks.clear();
  session.lru.length = 0;
  session.cachedBytes = 0;
  sessions.delete(key);
  debugLog("session closed", key);
}

setInterval(() => {
  const now = Date.now();
  for (const [key, session] of sessions) {
    if (now - session.lastAccessAt > IDLE_TEARDOWN_MS) dropSession(key);
  }
  for (const [key, cached] of downloadUrlCache) {
    if (cached.expiresAt <= now) downloadUrlCache.delete(key);
  }
}, REAPER_INTERVAL_MS);

// ---------------------------------------------------------------------------
// Block cache
// ---------------------------------------------------------------------------

function readMegaRange(file, start, end, signal, timeoutMs, priority) {
  const expected = end - start + 1;
  if (expected <= 0) return Promise.resolve(new Uint8Array(0));

  return acquireSlot(signal, priority).then(
    () =>
      new Promise((resolve, reject) => {
        let settled = false;
        let stream = null;
        let timer = null;
        const chunks = [];
        let total = 0;

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal) signal.removeEventListener("abort", onAbort);
        };
        const finish = (fn) => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            releaseSlot();
          } catch {
            /* slot already released */
          }
          fn();
        };
        const destroy = () => {
          try {
            stream?.destroy();
          } catch {
            /* already gone */
          }
        };
        function onAbort() {
          finish(() => {
            destroy();
            reject(abortError());
          });
        }

        if (signal?.aborted) {
          finish(() => reject(abortError()));
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });

        timer = setTimeout(() => {
          finish(() => {
            destroy();
            reject(new Error("Timed out reading cloud range"));
          });
        }, timeoutMs);

        try {
          stream = file.download({ start, end, maxConnections: 1 });
        } catch (error) {
          finish(() => reject(error));
          return;
        }

        stream.on("data", (chunk) => {
          if (settled) return;
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          const room = expected - total;
          if (room <= 0) return;
          const take = Math.min(room, bytes.length);
          const copy = new Uint8Array(take);
          copy.set(bytes.subarray(0, take));
          chunks.push(copy);
          total += take;
        });
        stream.on("end", () => {
          finish(() => {
            if (total < expected) {
              reject(new Error("Short read from cloud storage"));
              return;
            }
            if (chunks.length === 1) {
              resolve(chunks[0]);
              return;
            }
            const out = new Uint8Array(expected);
            let offset = 0;
            for (const chunk of chunks) {
              out.set(chunk, offset);
              offset += chunk.length;
              if (offset >= expected) break;
            }
            resolve(out);
          });
        });
        stream.on("error", (error) => finish(() => reject(error)));
      }),
    (error) => {
      // acquireSlot rejected (aborted before a connection was available).
      throw error;
    },
  );
}

// A block is cached as the chunks MEGA delivers it in. The media element can
// read a block while it is still arriving, so the first frame is not delayed by
// a full-block download.
function getBlockEntry(session, index, priority) {
  const existing = session.blocks.get(index);
  if (existing) {
    if (existing.status === "done") touchBlock(session, index);
    return existing;
  }
  const entry = startBlockFill(session, index, priority);
  session.blocks.set(index, entry);
  return entry;
}

function startBlockFill(session, index, priority) {
  const start = index * BLOCK_BYTES;
  const end = Math.min(session.size - 1, start + BLOCK_BYTES - 1);
  const entry = {
    index,
    start,
    end,
    expected: end - start + 1,
    chunks: [],
    total: 0,
    status: "loading",
    error: null,
    waiters: new Set(),
  };

  void (async () => {
    const signal = session.controller.signal;
    let stream = null;
    let settled = false;
    let timer = null;
    let startedAt = 0;

    const notify = () => {
      for (const waiter of [...entry.waiters]) waiter();
    };
    const terminate = (error) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener("abort", onAbort);
      try {
        releaseSlot();
      } catch {
        /* slot already released */
      }

      if (error) {
        entry.status = "error";
        entry.error = error;
        if (session.blocks.get(index) === entry) removeBlock(session, index);
      } else {
        entry.status = "done";
        entry.error = null;
        session.cachedBytes += entry.total;
        session.lru.push(index);
        if (startedAt) {
          debugLog(
            "block",
            index,
            entry.total,
            `${Math.round(entry.total / 1024 / Math.max(0.001, (Date.now() - startedAt) / 1000))} KB/s`,
          );
        }
        evictBlocks(session, index);
        enforceGlobalCacheBudget(session.key);
      }
      notify();
    };
    function onAbort() {
      try {
        stream?.destroy();
      } catch {
        /* already gone */
      }
      terminate(abortError());
    }

    try {
      await acquireSlot(signal, priority);
    } catch (error) {
      entry.status = "error";
      entry.error = error;
      if (session.blocks.get(index) === entry) removeBlock(session, index);
      notify();
      return;
    }

    if (session.closed || signal.aborted) {
      terminate(abortError());
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      try {
        stream?.destroy();
      } catch {
        /* already gone */
      }
      terminate(new Error("Timed out reading cloud range"));
    }, BLOCK_TIMEOUT_MS);

    let attempts = 0;

    const attach = (active) => {
      startedAt = Date.now();
      active.on("data", (chunk) => {
        if (settled || session.closed || stream !== active) return;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        const room = entry.expected - entry.total;
        if (room <= 0) return;
        const take = Math.min(room, bytes.length);
        const copy = new Uint8Array(take);
        copy.set(bytes.subarray(0, take));
        entry.chunks.push(copy);
        entry.total += take;
        notify();
      });
      active.on("end", () => {
        if (settled || stream !== active) return;
        if (entry.total < entry.expected) {
          terminate(new Error("Short read from cloud storage"));
          return;
        }
        terminate(null);
      });
      active.on("error", (error) => {
        if (settled || stream !== active) return;
        // A cached download URL can expire mid-session. If nothing was
        // delivered yet, drop the cached URLs and retry the block once with a
        // fresh one instead of failing playback.
        if (entry.total === 0 && attempts < 1 && isRetryableBlockError(error)) {
          attempts += 1;
          clearDownloadUrls();
          try {
            active.destroy();
          } catch {
            /* already gone */
          }
          openStream();
          return;
        }
        terminate(error);
      });
    };

    const openStream = () => {
      try {
        stream = session.file.download({ start, end, maxConnections: 1 });
      } catch (error) {
        terminate(error);
        return;
      }
      attach(stream);
    };

    openStream();
  })();

  return entry;
}

function isRetryableBlockError(error) {
  const name = String(error?.name ?? "");
  const message = String(error?.message ?? error ?? "");
  if (name === "AbortError" || /aborted/i.test(message)) return false;
  if (/509|bandwidth|quota|short read|timed out/i.test(message)) return false;
  return true;
}

/** Resolve once the block holds at least `needed` bytes (or fails). */
function waitForBlockBytes(entry, needed, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      entry.waiters.delete(check);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const done = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    function onAbort() {
      done(abortError());
    }
    function check() {
      if (entry.status === "error") {
        done(entry.error ?? new Error("Cloud read failed"));
        return;
      }
      if (entry.total >= needed || entry.status === "done") done(null);
    }

    if (signal?.aborted) {
      done(abortError());
      return;
    }
    entry.waiters.add(check);
    signal?.addEventListener("abort", onAbort, { once: true });
    check();
  });
}

/** Copy bytes [from, to) out of a (possibly still filling) block. */
function sliceEntry(entry, from, to) {
  let chunkStart = 0;
  for (const chunk of entry.chunks) {
    const chunkEnd = chunkStart + chunk.length;
    if (from >= chunkStart && to <= chunkEnd) {
      return chunk.subarray(from - chunkStart, to - chunkStart);
    }
    chunkStart = chunkEnd;
    if (chunkStart >= to) break;
  }

  const out = new Uint8Array(to - from);
  let written = 0;
  chunkStart = 0;
  for (const chunk of entry.chunks) {
    const chunkEnd = chunkStart + chunk.length;
    if (chunkEnd > from && chunkStart < to) {
      const copyFrom = Math.max(from, chunkStart) - chunkStart;
      const copyTo = Math.min(to, chunkEnd) - chunkStart;
      out.set(chunk.subarray(copyFrom, copyTo), written);
      written += copyTo - copyFrom;
    }
    chunkStart = chunkEnd;
    if (chunkStart >= to) break;
  }
  return written === out.length ? out : out.subarray(0, written);
}

function touchBlock(session, index) {
  const at = session.lru.indexOf(index);
  if (at >= 0) {
    session.lru.splice(at, 1);
    session.lru.push(index);
  }
}

function removeBlock(session, index) {
  const entry = session.blocks.get(index);
  if (!entry) return;
  if (entry.status === "done") session.cachedBytes -= entry.total;
  session.blocks.delete(index);
  const at = session.lru.indexOf(index);
  if (at >= 0) session.lru.splice(at, 1);
}

function evictBlocks(session, protectIndex) {
  const keepFrom = Math.max(
    0,
    Math.floor(Math.max(0, session.playhead - KEEP_BEHIND_BYTES) / BLOCK_BYTES),
  );
  // The current read-ahead window is sacred: those blocks are what playback is
  // about to consume. Everything outside it is fair game once the budget is hit.
  const keepTo = Math.floor(
    (session.playhead + lookaheadBytesFor(session)) / BLOCK_BYTES,
  );

  // Drop complete blocks fully behind the keep-behind window first.
  for (const [index, entry] of [...session.blocks]) {
    if (index === protectIndex || entry.status !== "done") continue;
    if (index < keepFrom) removeBlock(session, index);
  }

  // Then fall back to LRU, but never touch the active play window or a fill.
  let cursor = 0;
  while (
    session.cachedBytes > session.cacheBudgetBytes &&
    cursor < session.lru.length
  ) {
    const index = session.lru[cursor];
    const entry = session.blocks.get(index);
    if (
      index === protectIndex ||
      (index >= keepFrom && index <= keepTo) ||
      !entry ||
      entry.status !== "done"
    ) {
      cursor += 1;
      continue;
    }
    removeBlock(session, index);
  }
}

/**
 * Keep the combined cache of every session under the global ceiling. Idle
 * sessions give up their oldest complete blocks first; the active session is
 * never touched.
 */
function enforceGlobalCacheBudget(activeKey) {
  let total = 0;
  for (const session of sessions.values()) total += session.cachedBytes;
  if (total <= MAX_GLOBAL_CACHE_BYTES) return;

  const others = [...sessions.values()]
    .filter((session) => session.key !== activeKey)
    .sort((a, b) => a.lastAccessAt - b.lastAccessAt);

  for (const session of others) {
    if (total <= MAX_GLOBAL_CACHE_BYTES) return;
    for (const [index, entry] of [...session.blocks]) {
      if (total <= MAX_GLOBAL_CACHE_BYTES) return;
      if (entry.status !== "done") continue;
      total -= entry.total;
      removeBlock(session, index);
    }
  }
}

async function mapWithConcurrency(items, limit, worker) {
  let cursor = 0;
  const count = Math.min(limit, items.length);
  const runners = [];
  for (let i = 0; i < count; i += 1) {
    runners.push(
      (async () => {
        for (;;) {
          const at = cursor;
          cursor += 1;
          if (at >= items.length) return;
          await worker(items[at]);
        }
      })(),
    );
  }
  await Promise.all(runners);
}

function schedulePrefetch(session) {
  if (session.closed) return;
  if (session.prefetching) {
    session.prefetchPending = true;
    return;
  }
  session.prefetching = true;
  void runPrefetch(session)
    .catch(() => {
      /* prefetch failures must not break playback */
    })
    .finally(() => {
      session.prefetching = false;
      if (session.prefetchPending && !session.closed) {
        session.prefetchPending = false;
        schedulePrefetch(session);
      }
    });
}

async function runPrefetch(session) {
  if (session.failedUntil && Date.now() < session.failedUntil) return;

  const targetEnd = Math.min(
    session.size,
    session.playhead + lookaheadBytesFor(session),
  );
  const startIndex = Math.floor(session.playhead / BLOCK_BYTES);
  const endIndex = Math.floor((targetEnd - 1) / BLOCK_BYTES);
  const pending = [];
  for (let index = startIndex; index <= endIndex; index += 1) {
    if (session.closed) return;
    if (!session.blocks.has(index)) pending.push(index);
  }
  if (pending.length === 0) return;

  await mapWithConcurrency(pending, PARALLEL_BLOCKS, async (index) => {
    if (session.closed) return;
    const entry = getBlockEntry(session, index, false);
    try {
      await waitForBlockBytes(entry, entry.expected, session.controller.signal);
    } catch (error) {
      if (session.closed) return;
      // A failing block must not make every served block retry the whole
      // window; back off briefly (longer for quota errors).
      const delay = isQuotaError(error) ? 60_000 : 10_000;
      session.failedUntil = Math.max(session.failedUntil, Date.now() + delay);
    }
  });
}

function isQuotaError(error) {
  const message = String(error?.message ?? error ?? "");
  return /quota|509|bandwidth|transfer/i.test(message);
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

async function handleSubtitle(request, id, fileName) {
  const meta = streams.get(id);
  if (!meta) {
    return errorResponse(
      404,
      "This Watch item is not registered with the stream worker.",
      "not-registered",
    );
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "Only GET and HEAD are supported.", "method-not-allowed");
  }

  const match = /^(\d+)\.vtt$/.exec(fileName);
  const trackIndex = match ? Number(match[1]) : NaN;
  const subtitle = (meta.subtitles || []).find((track) => track.index === trackIndex);
  if (!subtitle || !subtitle.url) {
    return errorResponse(404, "Subtitle track not available.", "not-found");
  }

  const subtitleMeta = {
    ...meta,
    sourceUrl: subtitle.url,
    name: subtitle.name || "subtitles.vtt",
    size: typeof subtitle.size === "number" ? subtitle.size : 0,
    mimeType: "text/vtt",
  };

  try {
    if (meta.playbackMode === "mega-share" || meta.provider === "mega") {
      return await handleMegaStream(request, subtitleMeta);
    }
    if (meta.playbackMode === "direct") {
      return await handleDirectStream(request, subtitleMeta);
    }
    return errorResponse(400, "Unsupported playback mode.", "unsupported");
  } catch (error) {
    const message = String(error?.message ?? error ?? "");
    if (/quota|509|bandwidth|transfer/i.test(message)) {
      return errorResponse(429, "Cloud transfer quota exceeded.", "quota");
    }
    if (/ENOENT|not found|Node.*not found|\(-9\)/i.test(message)) {
      return errorResponse(404, "Subtitle track not found in cloud storage.", "not-found");
    }
    return errorResponse(502, "Cloud subtitle failed.", "upstream");
  }
}

async function handleStream(request, id) {
  const meta = streams.get(id);
  if (!meta) {
    return errorResponse(404, "This Watch item is not registered with the stream worker.", "not-registered");
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "Only GET and HEAD are supported.", "method-not-allowed");
  }

  try {
    if (meta.playbackMode === "mega-share" || meta.provider === "mega") {
      return await handleMegaStream(request, meta);
    }
    if (meta.playbackMode === "direct") {
      return await handleDirectStream(request, meta);
    }
    return errorResponse(400, "Unsupported playback mode.", "unsupported");
  } catch (error) {
    const message = String(error?.message ?? error ?? "");
    if (/quota|509|bandwidth|transfer/i.test(message)) {
      return errorResponse(429, "Cloud transfer quota exceeded.", "quota");
    }
    if (/ENOENT|not found|Node.*not found|\(-9\)/i.test(message)) {
      return errorResponse(404, "File not found in cloud storage.", "not-found");
    }
    return errorResponse(502, "Cloud stream failed.", "upstream");
  }
}

function loadMegaFile(meta) {
  if (!Mega || !Mega.File) return Promise.reject(new Error("MEGA playback adapter unavailable"));

  const cached = attributeCache.get(meta.sourceUrl);
  if (cached) return cached;

  const promise = (async () => {
    const api = getMegaApi();
    const file = api
      ? Mega.File.fromURL(meta.sourceUrl, { api })
      : Mega.File.fromURL(meta.sourceUrl);
    await file.loadAttributes();
    return file;
  })();

  attributeCache.set(meta.sourceUrl, promise);
  return promise.catch((error) => {
    attributeCache.delete(meta.sourceUrl);
    throw error;
  });
}

async function handleMegaStream(request, meta) {
  const file = await loadMegaFile(meta);
  const size = typeof file.size === "number" && file.size > 0 ? file.size : meta.size;

  if (!size || size <= 0) {
    return errorResponse(404, "Cloud file has no readable size.", "not-found");
  }

  const range = parseRange(request.headers.get("range"), size);
  if (range.status === 416) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  }

  const session = getSession(meta, file, size);

  // Fail fast on zero-filled/sparse uploads instead of letting the media
  // element download hundreds of megabytes before reporting DEMUXER_ERROR.
  // A transient failure while reading the head should not block playback; the
  // real range request will surface the upstream error.
  let integrity = { ok: true, reason: null };
  try {
    integrity = await verifyMegaHead(file, meta, size);
  } catch {
    integrity = { ok: true, reason: null };
  }
  if (!integrity.ok) {
    return errorResponse(
      422,
      "This cloud file appears incomplete or corrupt. Re-upload it from the worker and try again.",
      "corrupt",
    );
  }

  const headers = buildHeaders(meta, size, range);
  if (request.method === "HEAD") {
    return new Response(null, { status: range.status, headers });
  }

  session.lastAccessAt = Date.now();
  if (Math.abs(range.start - session.playhead) > BLOCK_BYTES) {
    // A seek re-centers read-ahead on the new position.
    session.playhead = range.start;
    schedulePrefetch(session);
  }

  const body = streamRange(session, range.start, range.end, request.signal);
  return new Response(body, { status: range.status, headers });
}

/**
 * Serve [start, end] from the block cache. Bytes are emitted as soon as a
 * block has them, so playback starts without waiting for a whole 4 MB block.
 */
function streamRange(session, start, end, signal) {
  const firstIndex = Math.floor(start / BLOCK_BYTES);
  const lastIndex = Math.floor(end / BLOCK_BYTES);
  let index = firstIndex;
  let offset = start - firstIndex * BLOCK_BYTES;
  let cancelled = Boolean(signal?.aborted);

  const onAbort = () => {
    cancelled = true;
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const finish = () => {
    cancelled = true;
    signal?.removeEventListener("abort", onAbort);
  };

  return new ReadableStream({
    async pull(controller) {
      if (cancelled) {
        finish();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        return;
      }
      if (index > lastIndex) {
        finish();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        return;
      }

      const blockStart = index * BLOCK_BYTES;
      const needed = Math.min(BLOCK_BYTES, end - blockStart + 1);

      if (offset >= needed) {
        index += 1;
        offset = 0;
        return;
      }

      const entry = getBlockEntry(session, index, true);
      try {
        await waitForBlockBytes(entry, offset + 1, signal);
      } catch (error) {
        finish();
        try {
          controller.error(error);
        } catch {
          /* response already gone */
        }
        return;
      }
      if (cancelled) {
        finish();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        return;
      }

      const available = Math.min(needed, entry.total);
      if (available > offset) {
        try {
          controller.enqueue(sliceEntry(entry, offset, available));
        } catch {
          finish();
          return;
        }
        offset = available;
        session.playhead = Math.max(session.playhead, blockStart + available);
        session.lastAccessAt = Date.now();
        schedulePrefetch(session);
      }

      if (offset >= needed) {
        index += 1;
        offset = 0;
      }
    },
    cancel() {
      // Keep the session (and its cache) so a seek can reuse nearby blocks.
      finish();
    },
  });
}

function verifyMegaHead(file, meta, size) {
  const cached = integrityCache.get(meta.sourceUrl);
  if (cached) return cached;

  const promise = (async () => {
    const maxBytes = Math.min(HEAD_PROBE_BYTES, size);
    if (maxBytes <= 0) return { ok: true, reason: null };
    const bytes = await readMegaRange(file, 0, maxBytes - 1, null, HEAD_PROBE_TIMEOUT_MS, true);
    const mime = resolveMime(meta);
    return isCorruptMediaHead(bytes, mime)
      ? { ok: false, reason: "corrupt" }
      : { ok: true, reason: null };
  })();

  integrityCache.set(meta.sourceUrl, promise);
  promise.catch(() => integrityCache.delete(meta.sourceUrl));
  return promise;
}

function asciiFromBytes(bytes, offset, length) {
  if (offset < 0 || offset + length > bytes.length) return "";
  let out = "";
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

function isMp4BoxType(type) {
  return (
    type === "ftyp" ||
    type === "styp" ||
    type === "moov" ||
    type === "moof" ||
    type === "mdat" ||
    type === "free" ||
    type === "skip" ||
    type === "wide" ||
    type === "junk" ||
    type === "pnot" ||
    type === "uuid" ||
    type === "sidx" ||
    type === "emsg" ||
    type === "meta"
  );
}

/** Keep this in sync with app/lib/mediaHead.ts. */
function isCorruptMediaHead(input, mimeType) {
  if (!input) return false;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length === 0) return true;
  if (bytes.every((value) => value === 0)) return true;

  const mime = String(mimeType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (
    mime === "video/mp4" ||
    mime === "video/x-m4v" ||
    mime === "video/quicktime" ||
    mime === "audio/mp4"
  ) {
    if (bytes.length < 12) return false;
    const boxSize =
      bytes[0] * 0x1000000 + bytes[1] * 0x10000 + bytes[2] * 0x100 + bytes[3];
    return !(
      (boxSize >= 8 || boxSize === 1) &&
      isMp4BoxType(asciiFromBytes(bytes, 4, 4))
    );
  }

  if (mime === "video/webm") {
    return !(
      bytes.length >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }

  if (mime === "video/ogg" || mime === "audio/ogg" || mime === "audio/opus") {
    return asciiFromBytes(bytes, 0, 4) !== "OggS";
  }

  if (mime === "audio/mpeg") {
    if (asciiFromBytes(bytes, 0, 3) === "ID3") return false;
    return !(bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
  }

  if (mime === "audio/flac") {
    return asciiFromBytes(bytes, 0, 4) !== "fLaC";
  }

  if (mime === "audio/wav") {
    return !(
      asciiFromBytes(bytes, 0, 4) === "RIFF" &&
      asciiFromBytes(bytes, 8, 4) === "WAVE"
    );
  }

  if (mime === "audio/aac") {
    return !(bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0);
  }

  return false;
}

async function handleDirectStream(request, meta) {
  const headers = new Headers();
  const range = request.headers.get("range");
  if (range) headers.set("Range", range);

  const response = await fetch(meta.sourceUrl, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers,
    cache: "no-store",
  });

  return response;
}

function parseRange(header, size) {
  if (!header) return { status: 200, start: 0, end: size - 1 };

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { status: 200, start: 0, end: size - 1 };

  let start;
  let end;

  if (match[1] === "") {
    if (match[2] === "") return { status: 416, start: 0, end: -1 };
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { status: 416, start: 0, end: -1 };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(size - 1, Number(match[2]));
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= size ||
    end < start
  ) {
    return { status: 416, start: 0, end: -1 };
  }

  return { status: 206, start, end };
}

function buildHeaders(meta, size, range) {
  const headers = new Headers();
  headers.set("Content-Type", resolveMime(meta));
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Cloud-File-Size", String(size));

  if (range.status === 206) {
    headers.set("Content-Length", String(range.end - range.start + 1));
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  } else {
    headers.set("Content-Length", String(size));
  }

  return headers;
}

function resolveMime(meta) {
  const stored = String(meta.mimeType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (stored && stored !== "application/octet-stream") return stored;
  return mimeType(meta.name);
}

function mimeType(name) {
  const base = String(name || "").split(/[?#]/)[0];
  const dot = base.lastIndexOf(".");
  const extension = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  return MIME_TYPES[extension] || "application/octet-stream";
}

function errorResponse(status, message, code) {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-StreamLift-Error": code,
    },
  });
}
