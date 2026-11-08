/**
 * Shared Watch-item types.
 *
 * These are deliberately provider-agnostic. `provider` identifies the storage
 * backend and `playbackMode` tells the player how to consume `sourceUrl`:
 *   mega + mega-share -> megajs range decryption in the service worker
 *   future s3 + direct -> plain range fetch
 */

export type WatchKind = "video" | "audio";

/** One audio track preserved inside the cloud MP4. */
export interface WatchAudioTrack {
  /** Zero-based position in the player's audio menu. */
  index: number;
  /** Absolute ffmpeg stream index in the source file. */
  streamIndex: number;
  codec: string | null;
  channels: number | null;
  language: string | null;
  title: string | null;
  default: boolean;
}

/** One subtitle track preserved/reported for the cloud MP4. */
export interface WatchSubtitleTrack {
  /** Zero-based position in the player's subtitle menu. */
  index: number;
  /** Absolute ffmpeg stream index in the source file. */
  streamIndex: number;
  codec: string | null;
  language: string | null;
  title: string | null;
  default: boolean;
  forced: boolean;
  /** Image-based tracks cannot be rendered in a browser. */
  bitmap: boolean;
  /** MEGA share URL of the extracted WebVTT sidecar (text tracks only). */
  url?: string | null;
  /** Sidecar byte size, when known. */
  size?: number | null;
}

export interface WatchItemDto {
  id: string;
  provider: string;
  providerItemId: string | null;
  name: string;
  fileSize: number | null;
  kind: WatchKind;
  mimeType: string | null;
  sourceUrl: string;
  playbackMode: string;
  audioTracks: WatchAudioTrack[];
  subtitleTracks: WatchSubtitleTrack[];
  sourceDownloadId: string | null;
  createdAt: string | null;
}
