"use client";

import type { WatchItemDto } from "./watchTypes";

const SERVICE_WORKER_PATH = "/mega-stream-sw.js?v=6";
const STREAM_PREFIX = "/__mega-stream";

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

/** Virtual same-origin URL the media element points at. */
export function cloudStreamUrl(id: string): string {
  return `${STREAM_PREFIX}/${encodeURIComponent(id)}`;
}

export function isCloudStreamUrl(url: string): boolean {
  return url.startsWith(`${STREAM_PREFIX}/`);
}

/** Extract the Watch item id from a `/__mega-stream/<id>` URL. */
export function watchStreamIdFromUrl(url: string): string | null {
  if (!url.startsWith(`${STREAM_PREFIX}/`)) return null;
  const [rawId] = url.slice(STREAM_PREFIX.length + 1).split("/");
  if (!rawId) return null;
  try {
    return decodeURIComponent(rawId);
  } catch {
    return rawId;
  }
}

/**
 * Tell the service worker how far ahead to prefetch. The worker converts this
 * to bytes using the media bitrate (file size ÷ duration) once the player
 * reports it, so small and large files both get a time-based buffer.
 */
export function setWatchStreamPreBuffer(id: string, seconds: number): void {
  if (!id || !Number.isFinite(seconds) || seconds <= 0) return;
  navigator.serviceWorker?.controller?.postMessage({
    type: "set-stream-prebuffer",
    id,
    seconds,
  });
}

/** Report the media duration so the worker can derive the file's bitrate. */
export function setWatchStreamDuration(id: string, duration: number): void {
  if (!id || !Number.isFinite(duration) || duration <= 0) return;
  navigator.serviceWorker?.controller?.postMessage({
    type: "set-stream-duration",
    id,
    duration,
  });
}

/**
 * Register the cloud-media service worker and wait until it controls this page.
 *
 * The first visit after registration needs a `controllerchange` before media
 * requests are intercepted, hence the short wait.
 */
export async function ensureWatchStreamWorker(): Promise<boolean> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return false;

  if (!registrationPromise) {
    registrationPromise = navigator.serviceWorker
      .register(SERVICE_WORKER_PATH, { scope: "/" })
      .catch(() => {
        // Allow a later attempt (e.g. after the user comes back online).
        registrationPromise = null;
        return null;
      });
  }

  const registration = await registrationPromise;
  if (!registration) return false;

  try {
    await navigator.serviceWorker.ready;
  } catch {
    return false;
  }

  if (navigator.serviceWorker.controller?.scriptURL.includes("v=6")) return true;

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      navigator.serviceWorker.removeEventListener("controllerchange", finish);
      resolve();
    };
    navigator.serviceWorker.addEventListener("controllerchange", finish);
    window.setTimeout(finish, 3_000);
  });

  // A stale v2 worker may still be in control after the wait. Reporting it as
  // ready would send registrations to a worker that cannot serve subtitles, so
  // only accept the current worker version.
  return Boolean(navigator.serviceWorker.controller?.scriptURL.includes("v=6"));
}

/** Hand the share URL/metadata to the service worker for one Watch item. */
export async function registerWatchStream(
  item: Pick<
    WatchItemDto,
    | "id"
    | "provider"
    | "playbackMode"
    | "sourceUrl"
    | "name"
    | "fileSize"
    | "mimeType"
    | "subtitleTracks"
  >,
): Promise<boolean> {
  const controller = navigator.serviceWorker?.controller;
  if (!controller) return false;

  const subtitles = (item.subtitleTracks ?? [])
    .filter((track) => Boolean(track.url) && !track.bitmap)
    .map((track) => ({
      index: track.index,
      url: track.url,
      name: track.title || track.language || `Subtitle ${track.index + 1}`,
      size: track.size ?? 0,
      language: track.language,
      title: track.title,
      default: track.default,
      forced: track.forced,
    }));

  return new Promise<boolean>((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(false), 1_500);

    channel.port1.onmessage = (event) => {
      if (event.data?.type !== "watch-stream-registered") return;
      window.clearTimeout(timer);
      resolve(true);
    };

    controller.postMessage(
      {
        type: "register-watch-stream",
        id: item.id,
        provider: item.provider,
        playbackMode: item.playbackMode,
        sourceUrl: item.sourceUrl,
        name: item.name,
        size: item.fileSize ?? 0,
        mimeType: item.mimeType ?? "",
        subtitles,
      },
      [channel.port2],
    );
  });
}

export function unregisterWatchStream(id: string): void {
  navigator.serviceWorker?.controller?.postMessage({
    type: "unregister-watch-stream",
    id,
  });
}

export interface WatchStreamProbe {
  ok: boolean;
  status: number;
  size: number | null;
  error: string | null;
}

/**
 * HEAD the virtual stream URL. The service worker resolves the cloud file and
 * reports a concrete status before the player commits to a source, which lets
 * us surface "file not found"/quota errors instead of a generic media error.
 */
export async function probeWatchStream(
  id: string,
  timeoutMs = 30_000,
): Promise<WatchStreamProbe> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(cloudStreamUrl(id), {
      method: "HEAD",
      cache: "no-store",
      signal: controller.signal,
    });
    const sizeHeader = response.headers.get("x-cloud-file-size");
    return {
      ok: response.ok,
      status: response.status,
      size: sizeHeader ? Number(sizeHeader) : null,
      error: response.headers.get("x-streamlift-error"),
    };
  } catch {
    return { ok: false, status: 0, size: null, error: "network" };
  } finally {
    window.clearTimeout(timer);
  }
}
