"use client";

/**
 * In-browser MP4 remuxing for multi-audio files.
 *
 * Chrome/Firefox expose no `HTMLMediaElement.audioTracks`, so a progressive
 * MP4 that contains several interleaved audio tracks can only ever play the
 * first one through a plain `<video src>`. This module takes over playback for
 * such files: it ranges MP4 bytes from the delivery URL (a cloud service
 * worker response or a local blob), demuxes them with mp4box.js and appends
 * each track to its own MediaSource buffer. Switching audio then swaps the
 * samples in the audio buffer instead of reloading the file.
 *
 * Only multi-audio MP4s pay for this path; single-audio files keep the normal
 * native `<video src>` playback.
 */

import type { ISOFile, Movie, Track } from "mp4box";

export interface RemuxAudioTrack {
  id: number;
  label: string;
  language: string | null;
  channels: number | null;
  default: boolean;
}

export interface RemuxHooks {
  /** Called once the real track list is known. `selected` is a track id. */
  onTracks: (tracks: RemuxAudioTrack[], selected: number) => void;
  onSelectedAudio: (id: number) => void;
  /** True while a newly selected track's buffer is being refilled. */
  onSwitching?: (active: boolean) => void;
  /** Codec/MSE/parse failure: the caller should fall back to native src. */
  onUnsupported: (reason: string) => void;
  /** Unrecoverable delivery failure. */
  onError: (message: string) => void;
}

export interface RemuxSession {
  selectAudio: (id: number) => void;
  /** Skip a damaged/stalled position; mirrors MediaEngine.skipStalledFragment. */
  recover: () => boolean;
  destroy: () => void;
}

export interface RemuxOptions {
  media: HTMLMediaElement;
  url: string;
  initialAudioId?: number;
  /** Live read-ahead target in seconds; consulted on every fetch tick. */
  getBufferAheadSeconds?: () => number | undefined;
  hooks: RemuxHooks;
}

type MP4BoxModule = typeof import("mp4box");

let mp4boxPromise: Promise<MP4BoxModule> | null = null;

function loadMp4Box(): Promise<MP4BoxModule> {
  mp4boxPromise ??= import("mp4box");
  return mp4boxPromise;
}

type MediaSourceCtor = new () => MediaSource;

function mediaSourceCtor(): MediaSourceCtor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    MediaSource?: MediaSourceCtor;
    ManagedMediaSource?: MediaSourceCtor;
  };
  return scope.MediaSource ?? scope.ManagedMediaSource ?? null;
}

function typeSupported(mime: string): boolean {
  const ctor = mediaSourceCtor();
  if (!ctor) return false;
  const probe = ctor as unknown as {
    isTypeSupported?: (type: string) => boolean;
  };
  return typeof probe.isTypeSupported === "function"
    ? probe.isTypeSupported(mime)
    : false;
}

function trackMime(track: Track, kind: "video" | "audio"): string {
  const codec = (track.codec || "").trim();
  return codec ? `${kind}/mp4; codecs="${codec}"` : `${kind}/mp4`;
}

function cleanLanguage(value: string | null | undefined): string | null {
  const language = (value || "").trim();
  return language && language.toLowerCase() !== "und" ? language : null;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: string }).name === "AbortError"
  );
}

function isQuotaError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { name?: string }).name === "QuotaExceededError" ||
      (error as { code?: number }).code === 22)
  );
}

/** One MB per fetch keeps seeks responsive without hammering the worker. */
const CHUNK_BYTES = 1 << 20;
/** Default read-ahead target: 1.5 minutes, matching the cloud stream worker. */
const DEFAULT_AHEAD_SECONDS = 90;
const BACK_BUFFER_SECONDS = 30;
/** A faststart MP4 puts moov inside the first few MB. Give up beyond this. */
const MOOV_SCAN_LIMIT_BYTES = 48 << 20;
const SEGMENT_SAMPLES = 100;
const MAX_CONSECUTIVE_ERRORS = 10;

interface SegmentItem {
  buffer: ArrayBuffer;
  trackId: number;
  sampleNum: number;
  isInit: boolean;
}

interface BufferState {
  kind: "video" | "audio";
  sb: SourceBuffer;
  mime: string;
  queue: SegmentItem[];
  current: SegmentItem | null;
  trimming: boolean;
}

interface AudioEntry {
  ordinal: number;
  track: Track;
  mime: string;
  init: ArrayBuffer | null;
}

export function startMp4Remux(options: RemuxOptions): RemuxSession {
  const { media, url, hooks } = options;
  const aheadSeconds =
    options.getBufferAheadSeconds ?? (() => DEFAULT_AHEAD_SECONDS);
  const initialAudioId = Math.max(0, Math.trunc(options.initialAudioId ?? 0));

  const listeners = new AbortController();

  let destroyed = false;
  let ready = false;
  let unsupported = false;

  let mp4box: MP4BoxModule | null = null;
  let mp4: ISOFile | null = null;
  let mediaSource: MediaSource | null = null;
  let objectUrl: string | null = null;
  let sourceOpen = false;
  let movie: Movie | null = null;

  let videoState: BufferState | null = null;
  let audioState: BufferState | null = null;
  let audioEntries: AudioEntry[] = [];
  let selectedOrdinal = initialAudioId;
  let selectedTrackId = -1;

  let fetchWant = 0;
  let fetchVersion = 0;
  let fetchBusy = false;
  let fetchTimer: number | null = null;
  let fetchAbort: AbortController | null = null;
  let fetchEof = false;
  let fetchErrors = 0;

  let opToken = 0;
  let switching = false;
  let recovering = false;
  let backBufferTimer: number | null = null;
  let endStreamSent = false;
  let blobPromise: Promise<Blob> | null = null;

  const sourceIsBlob = url.startsWith("blob:");

  function onUnsupported(reason: string): void {
    if (destroyed || unsupported) return;
    unsupported = true;
    hooks.onUnsupported(reason);
  }

  // ── Delivery ───────────────────────────────────────────────────────────────

  function getBlob(): Promise<Blob> {
    blobPromise ??= fetch(url, { cache: "no-store" }).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.blob();
    });
    return blobPromise;
  }

  async function fetchRange(
    start: number,
    end: number,
  ): Promise<Uint8Array> {
    if (sourceIsBlob) {
      const blob = await getBlob();
      return new Uint8Array(await blob.slice(start, end + 1).arrayBuffer());
    }
    const controller = new AbortController();
    fetchAbort = controller;
    try {
      const response = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        cache: "no-store",
        signal: controller.signal,
      });
      // A request that starts at (or past) EOF is a normal end-of-file, not a
      // delivery failure.
      if (response.status === 416) return new Uint8Array(0);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    } finally {
      if (fetchAbort === controller) fetchAbort = null;
    }
  }

  function toMp4Buffer(bytes: Uint8Array, fileStart: number) {
    const copy = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    // The class carries the absolute byte position mp4box needs for parsing.
    return mp4box!.MP4BoxBuffer.fromArrayBuffer(copy, fileStart);
  }

  function restartFetch(offset: number): void {
    if (destroyed) return;
    fetchVersion += 1;
    fetchWant = Math.max(0, Math.floor(offset));
    fetchEof = false;
    fetchErrors = 0;
    fetchAbort?.abort();
    fetchAbort = null;
    if (fetchTimer !== null) {
      window.clearTimeout(fetchTimer);
      fetchTimer = null;
    }
    schedulePump(0);
  }

  function schedulePump(delayMs: number): void {
    if (destroyed || fetchTimer !== null) return;
    fetchTimer = window.setTimeout(() => {
      fetchTimer = null;
      void pumpOnce();
    }, Math.max(0, delayMs));
  }

  async function pumpOnce(): Promise<void> {
    if (destroyed || fetchBusy || !mp4) return;
    fetchBusy = true;
    const version = fetchVersion;
    try {
      if (!ready && fetchWant > MOOV_SCAN_LIMIT_BYTES) {
        // moov is not at the front. Downloading the whole file to find it is
        // worse than letting the native element play the first track.
        onUnsupported("moov-not-at-front");
        return;
      }
      if (ready && bufferAhead() >= (aheadSeconds() ?? DEFAULT_AHEAD_SECONDS)) {
        schedulePump(300);
        return;
      }

      const range = await fetchRange(
        fetchWant,
        fetchWant + CHUNK_BYTES - 1,
      );
      if (destroyed || version !== fetchVersion) return;

      if (range.byteLength === 0) {
        fetchEof = true;
        maybeEndStream();
        return;
      }

      const fileStart = fetchWant;
      const next = mp4.appendBuffer(toMp4Buffer(range, fileStart));
      if (destroyed || version !== fetchVersion) return;
      fetchErrors = 0;

      // mp4box reports the next byte position it needs. For a normal
      // sequential file that is the end of the chunk we just fed.
      fetchWant =
        typeof next === "number" && next >= fileStart
          ? next
          : fileStart + range.byteLength;

      if (range.byteLength < CHUNK_BYTES) {
        fetchEof = true;
        maybeEndStream();
      }
    } catch (error) {
      if (destroyed || version !== fetchVersion || isAbortError(error)) return;
      fetchErrors += 1;
      if (fetchErrors >= MAX_CONSECUTIVE_ERRORS) {
        hooks.onError("Could not read this file for playback.");
        return;
      }
      schedulePump(Math.min(8000, 500 * 2 ** Math.min(fetchErrors, 4)));
      return;
    } finally {
      fetchBusy = false;
      if (!destroyed && !fetchEof) schedulePump(0);
    }
  }

  // ── MediaSource / SourceBuffers ────────────────────────────────────────────

  function createState(
    kind: "video" | "audio",
    sb: SourceBuffer,
    mime: string,
  ): BufferState {
    const state: BufferState = {
      kind,
      sb,
      mime,
      queue: [],
      current: null,
      trimming: false,
    };
    sb.addEventListener(
      "updateend",
      () => {
        const item = state.current;
        state.current = null;
        if (item && !item.isInit && item.sampleNum > 0 && mp4) {
          try {
            mp4.releaseUsedSamples(item.trackId, item.sampleNum);
          } catch {
            /* sample table already released */
          }
        }
        state.trimming = false;
        drain(state);
        maybeEndStream();
      },
      { signal: listeners.signal },
    );
    sb.addEventListener(
      "error",
      () => {
        if (!destroyed) hooks.onError("This file could not be decoded.");
      },
      { signal: listeners.signal },
    );
    return state;
  }

  function drain(state: BufferState): void {
    if (destroyed || !mediaSource || mediaSource.readyState !== "open") return;
    if (state.sb.updating || state.queue.length === 0) return;
    const item = state.queue.shift()!;
    state.current = item;
    try {
      state.sb.appendBuffer(item.buffer);
    } catch (error) {
      state.current = null;
      if (isQuotaError(error)) {
        state.queue.unshift(item);
        trimBackBuffer();
        scheduleDrain(state, 400);
        return;
      }
      hooks.onError("This file could not be buffered for playback.");
    }
  }

  function scheduleDrain(state: BufferState, delayMs: number): void {
    window.setTimeout(() => {
      if (!destroyed) drain(state);
    }, delayMs);
  }

  function appendSegment(
    state: BufferState,
    buffer: ArrayBuffer,
    trackId: number,
    sampleNum: number,
    isInit: boolean,
  ): void {
    state.queue.push({ buffer, trackId, sampleNum, isInit });
    drain(state);
  }

  function bufferAhead(): number {
    const time = media.currentTime;
    let end = time;
    for (const state of [videoState, audioState]) {
      if (!state) continue;
      const ranges = state.sb.buffered;
      for (let index = 0; index < ranges.length; index += 1) {
        const start = ranges.start(index);
        const stop = ranges.end(index);
        if (time >= start - 0.25 && time <= stop) {
          end = Math.max(end, stop);
          break;
        }
      }
    }
    return Math.max(0, end - time);
  }

  function trimBackBuffer(): void {
    if (!mediaSource || mediaSource.readyState !== "open") return;
    const time = media.currentTime;
    if (!Number.isFinite(time) || time <= BACK_BUFFER_SECONDS + 5) return;
    const end = time - BACK_BUFFER_SECONDS;
    for (const state of [videoState, audioState]) {
      if (!state || state.sb.updating || state.trimming) continue;
      if (!state.sb.buffered.length) continue;
      const start = state.sb.buffered.start(0);
      if (end > start + 1) {
        state.trimming = true;
        try {
          state.sb.remove(start, end);
        } catch {
          state.trimming = false;
        }
      }
    }
  }

  function waitForUpdateEnd(sb: SourceBuffer, timeoutMs = 6000): Promise<void> {
    if (!sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        sb.removeEventListener("updateend", finish);
        window.clearTimeout(timer);
        resolve();
      };
      const timer = window.setTimeout(finish, timeoutMs);
      sb.addEventListener("updateend", finish);
    });
  }

  async function clearBufferedFrom(
    state: BufferState | null,
    start: number,
  ): Promise<void> {
    if (!state || !mediaSource || mediaSource.readyState !== "open") return;
    if (state.sb.updating) await waitForUpdateEnd(state.sb);
    if (!state.sb.buffered.length) return;
    const end = state.sb.buffered.end(state.sb.buffered.length - 1);
    if (end <= start + 0.05) return;
    try {
      state.sb.remove(start, end);
    } catch {
      return;
    }
    await waitForUpdateEnd(state.sb);
  }

  async function clearAllBuffered(state: BufferState): Promise<void> {
    if (!mediaSource || mediaSource.readyState !== "open") return;
    if (state.sb.updating) await waitForUpdateEnd(state.sb);
    if (!state.sb.buffered.length) return;
    const start = state.sb.buffered.start(0);
    const end = state.sb.buffered.end(state.sb.buffered.length - 1);
    if (end <= start) return;
    try {
      state.sb.remove(start, end);
    } catch {
      return;
    }
    await waitForUpdateEnd(state.sb);
  }

  function bufferedAt(sb: SourceBuffer, time: number): boolean {
    const ranges = sb.buffered;
    for (let index = 0; index < ranges.length; index += 1) {
      if (
        time >= ranges.start(index) - 0.15 &&
        time <= ranges.end(index) - 0.1
      ) {
        return true;
      }
    }
    return false;
  }

  function isBufferedAt(time: number): boolean {
    if (!videoState && !audioState) return false;
    const videoOk = !videoState || bufferedAt(videoState.sb, time);
    const audioOk = !audioState || bufferedAt(audioState.sb, time);
    return videoOk && audioOk;
  }

  function maybeEndStream(): void {
    if (!fetchEof || endStreamSent || !mediaSource) return;
    if (mediaSource.readyState !== "open") return;
    for (const state of [videoState, audioState]) {
      if (!state) continue;
      if (state.sb.updating || state.queue.length > 0) return;
    }
    // Keep the MediaSource open until playback approaches the end: switching
    // audio (or seeking) after endOfStream() would be unable to append.
    const duration = mediaSource.duration;
    if (
      Number.isFinite(duration) &&
      duration > 0 &&
      media.currentTime < duration - 2.5
    ) {
      return;
    }
    endStreamSent = true;
    try {
      mediaSource.endOfStream();
    } catch {
      /* the element can be torn down first */
    }
  }

  // ── mp4box callbacks ───────────────────────────────────────────────────────

  function onReady(info: Movie): void {
    if (destroyed) return;
    movie = info;
    if (sourceOpen) setupBuffers();
  }

  function onSegment(
    id: number,
    user: unknown,
    buffer: ArrayBuffer,
    nextSample: number,
  ): void {
    if (destroyed) return;
    if (videoState && user === videoState) {
      appendSegment(videoState, buffer, id, nextSample, false);
      return;
    }
    if (audioState && user === audioState) {
      if (id === selectedTrackId) {
        appendSegment(audioState, buffer, id, nextSample, false);
      } else if (mp4) {
        // Still extracted so a switch can start from this position, but never
        // mixed into the active audio track.
        try {
          mp4.releaseUsedSamples(id, nextSample);
        } catch {
          /* ignore */
        }
      }
    }
  }

  function setupBuffers(): void {
    if (!movie || !mp4 || !mediaSource || ready) return;
    if (mediaSource.readyState !== "open") return;

    const videoTrack = movie.videoTracks[0] ?? null;
    const videoMime = videoTrack ? trackMime(videoTrack, "video") : "";
    if (videoTrack && !videoMime) {
      onUnsupported("video-codec");
      return;
    }
    if (videoTrack && !typeSupported(videoMime)) {
      onUnsupported("video-codec");
      return;
    }

    const audioList = movie.audioTracks ?? [];
    if (audioList.length === 0) {
      onUnsupported("no-audio");
      return;
    }

    const entries: AudioEntry[] = [];
    for (let ordinal = 0; ordinal < audioList.length; ordinal += 1) {
      const track = audioList[ordinal];
      if (!track) continue;
      const mime = trackMime(track, "audio");
      if (!mime || !typeSupported(mime)) continue;
      entries.push({ ordinal, track, mime, init: null });
    }
    if (entries.length === 0) {
      onUnsupported("audio-codec");
      return;
    }
    audioEntries = entries;

    if (!entries.some((entry) => entry.ordinal === selectedOrdinal)) {
      selectedOrdinal = entries[0].ordinal;
    }
    const selected =
      entries.find((entry) => entry.ordinal === selectedOrdinal) ?? entries[0];

    try {
      if (videoTrack) {
        const sb = mediaSource.addSourceBuffer(videoMime);
        videoState = createState("video", sb, videoMime);
        mp4.setSegmentOptions(videoTrack.id, videoState, {
          nbSamples: SEGMENT_SAMPLES,
        });
      }
      const audioSb = mediaSource.addSourceBuffer(selected.mime);
      audioState = createState("audio", audioSb, selected.mime);
      // Every usable audio track is segmented so a switch can start at the
      // current playhead without re-parsing the moov.
      for (const entry of entries) {
        mp4.setSegmentOptions(entry.track.id, audioState, {
          nbSamples: SEGMENT_SAMPLES,
        });
      }

      const inits = mp4.initializeSegmentation("per-track");
      let videoInit: ArrayBuffer | null = null;
      for (const init of inits) {
        if (videoTrack && init.id === videoTrack.id) {
          videoInit = init.buffer;
          continue;
        }
        const entry = entries.find((candidate) => candidate.track.id === init.id);
        if (entry) entry.init = init.buffer;
      }
      if (!selected.init) {
        onUnsupported("init-segment");
        return;
      }

      // The duration setter throws while any SourceBuffer is updating, so set
      // it before the first append (init segments below).
      const duration = movie.isFragmented && movie.fragment_duration
        ? movie.fragment_duration.num / movie.fragment_duration.den
        : movie.duration / movie.timescale;
      if (Number.isFinite(duration) && duration > 0) {
        try {
          mediaSource.duration = duration;
        } catch {
          /* duration is advisory for MSE search */
        }
      }

      if (videoTrack) {
        if (!videoInit || !videoState) {
          onUnsupported("init-segment");
          return;
        }
        appendSegment(videoState, videoInit, videoTrack.id, 0, true);
      }
      appendSegment(audioState, selected.init, selected.track.id, 0, true);
    } catch (error) {
      console.warn("[playback] mp4 remux setup failed", error);
      onUnsupported("setup-failed");
      return;
    }

    selectedTrackId = selected.track.id;

    ready = true;
    // Seek first, then start: appendBuffer() calls processSamples() itself
    // right after onReady, and seek(0) resets nextSample to the first RAP so
    // that processing runs exactly once.
    const seek = mp4.seek(0, true);
    mp4.start();
    restartFetch(seek.offset);

    const report: RemuxAudioTrack[] = entries.map((entry) => ({
      id: entry.ordinal,
      label:
        (entry.track.name || "").trim() ||
        cleanLanguage(entry.track.language) ||
        `Track ${entry.ordinal + 1}`,
      language: cleanLanguage(entry.track.language),
      channels: entry.track.audio?.channel_count ?? null,
      default: entry.ordinal === selectedOrdinal,
    }));
    hooks.onTracks(report, selectedOrdinal);

    void media.play().catch(() => undefined);
  }

  // ── Seeking and audio switching ────────────────────────────────────────────

  function clearQueues(): void {
    for (const state of [videoState, audioState]) {
      if (!state) continue;
      for (const item of state.queue) {
        if (!item.isInit && item.sampleNum > 0 && mp4) {
          try {
            mp4.releaseUsedSamples(item.trackId, item.sampleNum);
          } catch {
            /* ignore */
          }
        }
      }
      state.queue.length = 0;
    }
  }

  function hardSeek(target: number, recovery: boolean): void {
    if (!mp4 || !ready || destroyed) return;
    const token = ++opToken;
    recovering = true;
    const time = Math.max(0, target);
    void (async () => {
      try {
        clearQueues();
        if (recovery) {
          await clearBufferedFrom(videoState, time);
          await clearBufferedFrom(audioState, time);
        }
        if (destroyed || token !== opToken || !mp4) return;
        // Let in-flight appends finish so their samples are released; only
        // then does mp4box's seek report the real refetch position.
        clearQueues();
        if (videoState?.sb.updating) await waitForUpdateEnd(videoState.sb);
        if (audioState?.sb.updating) await waitForUpdateEnd(audioState.sb);
        clearQueues();
        if (destroyed || token !== opToken || !mp4) return;
        const seek = mp4.seek(time, true);
        // Process samples that are still held by mp4box's read buffer; any
        // gap is filled by the fetch scheduled below.
        mp4.start();
        restartFetch(seek.offset);
      } catch (error) {
        if (destroyed || token !== opToken) return;
        console.warn("[playback] mp4 remux seek failed", error);
        restartFetch(Math.max(0, time - 1));
      } finally {
        if (token === opToken) recovering = false;
      }
    })();
  }

  function onSeeking(): void {
    if (destroyed || !ready || switching || recovering) return;
    const time = media.currentTime;
    if (!Number.isFinite(time)) return;
    if (isBufferedAt(time)) return;
    hardSeek(time, false);
  }

  function selectAudio(id: number): void {
    if (destroyed || !ready || !mp4 || !audioState) return;
    if (!mediaSource || mediaSource.readyState !== "open") return;
    if (id === selectedOrdinal) return;
    const entry = audioEntries.find(
      (candidate) => candidate.ordinal === id && candidate.init,
    );
    if (!entry) return;

    const token = ++opToken;
    switching = true;
    hooks.onSwitching?.(true);
    const target = media.currentTime;
    const wasPlaying = !media.paused && !media.ended;
    let movedDuringSwitch = false;
    if (wasPlaying) {
      try {
        media.pause();
      } catch {
        /* element may already be torn down */
      }
    }

    void (async () => {
      try {
        const state = audioState;
        if (!state) return;
        // Drop anything not yet appended (releasing its samples) before the
        // buffer is cleared, so the old audio cannot leak into the new track.
        clearQueues();
        if (state.sb.updating) await waitForUpdateEnd(state.sb);
        if (destroyed || token !== opToken) return;

        await clearAllBuffered(state);
        if (destroyed || token !== opToken) return;

        if (state.mime !== entry.mime) {
          try {
            state.sb.changeType(entry.mime);
          } catch {
            /* same codec family: keep the existing parser */
          }
          state.mime = entry.mime;
        }

        selectedOrdinal = id;
        selectedTrackId = entry.track.id;
        appendSegment(state, entry.init!, entry.track.id, 0, true);

        // Re-read around the playhead so this track's samples are produced
        // from the current position. Video is re-buffered too, which keeps the
        // two SourceBuffers aligned.
        clearQueues();
        await clearBufferedFrom(videoState, target);
        if (destroyed || token !== opToken || !mp4) return;
        const seek = mp4.seek(target, true);
        mp4.start();
        restartFetch(seek.offset);
        hooks.onSelectedAudio(id);
        await waitForAudioAt(target, 4000);
        movedDuringSwitch = Math.abs(media.currentTime - target) > 1;
      } catch (error) {
        if (!destroyed && token === opToken) {
          console.warn("[playback] mp4 remux audio switch failed", error);
          // The old track may already be cleared; make sure the selected one
          // gets refilled at the playhead instead of leaving a silent gap.
          try {
            if (mp4) {
              const seek = mp4.seek(target, true);
              mp4.start();
              restartFetch(seek.offset);
            }
          } catch {
            /* session is being torn down */
          }
        }
      } finally {
        if (token === opToken) {
          switching = false;
          hooks.onSwitching?.(false);
          if (wasPlaying && !destroyed) {
            void media.play().catch(() => undefined);
          }
          if (movedDuringSwitch && !destroyed) {
            // The user moved the playhead while the new track was filling;
            // start a fresh seek so the buffers follow them.
            hardSeek(media.currentTime, false);
          }
        }
      }
    })();
  }

  function waitForAudioAt(time: number, timeoutMs: number): Promise<void> {
    const state = audioState;
    if (!state) return Promise.resolve();
    const check = () => bufferedAt(state.sb, time);
    if (check()) return Promise.resolve();
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const tick = () => {
        if (
          destroyed ||
          check() ||
          Math.abs(media.currentTime - time) > 1 ||
          Date.now() >= deadline
        ) {
          resolve();
          return;
        }
        window.setTimeout(tick, 100);
      };
      tick();
    });
  }

  function recover(): boolean {
    if (destroyed || !ready || switching) return false;
    const time = media.currentTime;
    const limit =
      Number.isFinite(media.duration) && media.duration > 0
        ? Math.max(0, media.duration - 0.25)
        : time + 1;
    const target = Math.min(time + 1, limit);
    try {
      media.currentTime = target;
    } catch {
      return false;
    }
    hardSeek(target, true);
    return true;
  }

  function onMediaError(): void {
    if (destroyed || !media.error) return;
    onUnsupported("media-error");
  }

  // ── Bootstrap ──────────────────────────────────────────────────────────────

  async function init(): Promise<void> {
    const ctor = mediaSourceCtor();
    if (!ctor) {
      onUnsupported("mse-unavailable");
      return;
    }
    try {
      mp4box = await loadMp4Box();
    } catch (error) {
      console.warn("[playback] could not load mp4box", error);
      onUnsupported("remux-module");
      return;
    }
    if (destroyed) return;

    mp4 = mp4box.createFile();
    mp4.onReady = onReady;
    mp4.onSegment = onSegment;
    mp4.onError = (module, message) => {
      // mp4box reports recoverable parse warnings here too; only the
      // moov/startup watchdog promotes a failure.
      console.warn("[playback] mp4box error", module, message);
    };

    const source = new ctor();
    mediaSource = source;
    source.addEventListener("sourceopen", onSourceOpen, {
      signal: listeners.signal,
    });
    objectUrl = URL.createObjectURL(source);
    media.src = objectUrl;
    media.addEventListener("seeking", onSeeking, { signal: listeners.signal });
    media.addEventListener("error", onMediaError, { signal: listeners.signal });
    media.addEventListener("timeupdate", maybeEndStream, {
      signal: listeners.signal,
    });

    backBufferTimer = window.setInterval(trimBackBuffer, 5000);
    window.setTimeout(() => {
      if (!ready && !destroyed && !unsupported) {
        onUnsupported("moov-timeout");
      }
    }, 60000);

    restartFetch(0);
  }

  function onSourceOpen(): void {
    if (destroyed) return;
    sourceOpen = true;
    if (movie) setupBuffers();
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    fetchVersion += 1;
    fetchAbort?.abort();
    fetchAbort = null;
    if (fetchTimer !== null) {
      window.clearTimeout(fetchTimer);
      fetchTimer = null;
    }
    if (backBufferTimer !== null) {
      window.clearInterval(backBufferTimer);
      backBufferTimer = null;
    }
    listeners.abort();
    clearQueues();
    if (mediaSource) {
      try {
        if (mediaSource.readyState === "open") mediaSource.endOfStream();
      } catch {
        /* element may be gone */
      }
    }
    if (objectUrl) {
      const stale = objectUrl;
      objectUrl = null;
      window.setTimeout(() => URL.revokeObjectURL(stale), 0);
    }
    mp4 = null;
    mp4box = null;
    mediaSource = null;
    videoState = null;
    audioState = null;
  }

  // Start on a microtask so callers always receive the session handle before
  // any hook (notably onUnsupported) can fire.
  queueMicrotask(() => {
    if (!destroyed) void init();
  });

  return { selectAudio, recover, destroy };
}
