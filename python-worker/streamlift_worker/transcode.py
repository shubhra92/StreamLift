"""Convert downloaded video into a browser-playable MP4 before MEGA upload.

The app only offers conversion for downloads assigned to a worker whose storage
is MEGA. This module is the worker-side implementation:

* probe the file with the existing (cached) ffprobe wrapper;
* skip when the source is already an MP4 with H.264 8-bit + stereo AAC;
* remux when the video is H.264 and only the container/audio need changing;
* otherwise transcode to H.264 8-bit yuv420p + AAC-LC stereo + faststart.

HDR (PQ/HLG or BT.2020) sources are tone-mapped to SDR BT.709. Resolution caps
use the *long edge* so both landscape 4K and portrait 4K map to the expected
1080p/720p class without ever upscaling.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass, field, replace
from typing import Callable, Optional

from streamlift_worker import logger, streaming
from streamlift_worker.config import (
    CONVERT_1080_MAX_EDGE,
    CONVERT_720_MAX_EDGE,
    CONVERT_AUDIO_BITRATE,
    CONVERT_AUDIO_CHANNELS,
    CONVERT_CRF,
    CONVERT_DIR_NAME,
    CONVERT_DISK_HEADROOM,
    CONVERT_MAX_BUFSIZE,
    CONVERT_MAX_BUFSIZE_NATIVE,
    CONVERT_MAX_RATE,
    CONVERT_MAX_RATE_NATIVE,
    CONVERT_PRESET,
    CONVERT_PROGRESS_EVERY,
)

# Stored values. None / "original" means "do not touch the file".
OUTPUT_MP4_1080 = "mp4-1080"
OUTPUT_MP4_720 = "mp4-720"
OUTPUT_MP4_NATIVE = "mp4-native"

_MAX_EDGE_BY_FORMAT: dict[str, Optional[int]] = {
    OUTPUT_MP4_1080: CONVERT_1080_MAX_EDGE,
    OUTPUT_MP4_720: CONVERT_720_MAX_EDGE,
    OUTPUT_MP4_NATIVE: None,
}

VIDEO_EXTENSIONS = frozenset(
    {
        "mp4", "m4v", "webm", "mkv", "mov", "avi", "wmv", "flv", "ts",
        "m2ts", "mpg", "mpeg", "3gp", "ogv", "vob",
    }
)

_H264_COPY_PIX_FMTS = frozenset({"yuv420p", "yuvj420p", "nv12"})
_MP4_VIDEO_EXTENSIONS = frozenset({"mp4", "m4v"})


class TranscodeError(RuntimeError):
    """A conversion/remux failed and the download should fail."""


class TranscodeCancelled(RuntimeError):
    """The user cancelled while ffmpeg was running."""


# Subtitle codecs that ffmpeg can reliably convert to MP4 ``mov_text`` and to
# standalone WebVTT. Bitmap codecs (PGS/VobSub/DVB) are deliberately absent:
# they can only be burned into the video, not stored as selectable text tracks.
_CONVERTIBLE_SUBTITLE_CODECS = frozenset(
    {
        "subrip",
        "srt",
        "ass",
        "ssa",
        "mov_text",
        "webvtt",
        "text",
        "hdmv_text_subtitle",
    }
)


@dataclass(frozen=True)
class AudioTrackPlan:
    """One audio stream mapped into the output MP4."""

    stream_index: int
    copy: bool
    codec: Optional[str] = None
    channels: Optional[int] = None
    language: Optional[str] = None
    title: Optional[str] = None
    default: bool = False


@dataclass(frozen=True)
class SubtitleTrackPlan:
    """One text subtitle stream mapped into the output MP4 as ``mov_text``."""

    stream_index: int
    codec: Optional[str] = None
    language: Optional[str] = None
    title: Optional[str] = None
    default: bool = False
    forced: bool = False


@dataclass(frozen=True)
class ConversionPlan:
    """What the worker should do for one file."""

    action: str  # "skip" | "remux" | "transcode"
    scale_filter: Optional[str] = None
    tonemap: bool = False
    copy_audio: bool = False
    audio_tracks: tuple[AudioTrackPlan, ...] = ()
    subtitle_tracks: tuple[SubtitleTrackPlan, ...] = ()
    max_rate: str = CONVERT_MAX_RATE
    max_bufsize: str = CONVERT_MAX_BUFSIZE
    reason: str = ""


@dataclass
class TrackInfo:
    """Track metadata reported to the dashboard/Cloud Watch player.

    ``sidecar_path`` is a local WebVTT file created for text subtitles. The
    downloader uploads it to MEGA and fills in ``node_id``/``url``/``size``.
    """

    index: int
    stream_index: int
    codec: Optional[str] = None
    channels: Optional[int] = None
    language: Optional[str] = None
    title: Optional[str] = None
    default: bool = False
    forced: bool = False
    bitmap: bool = False
    sidecar_path: Optional[str] = None
    node_id: Optional[str] = None
    url: Optional[str] = None
    size: Optional[int] = None

    def as_report(self) -> dict:
        """JSON-safe shape persisted on the download/watch row."""
        data: dict = {
            "index": self.index,
            "streamIndex": self.stream_index,
            "codec": self.codec,
            "channels": self.channels,
            "language": self.language,
            "title": self.title,
            "default": self.default,
            "forced": self.forced,
            "bitmap": self.bitmap,
        }
        if self.url:
            data["url"] = self.url
        if self.size is not None:
            data["size"] = self.size
        if self.node_id:
            data["nodeId"] = self.node_id
        return data


@dataclass
class ConversionOutput:
    """Result of a conversion (or a skip) including preserved track metadata."""

    path: str
    basename: str
    audio_tracks: list[TrackInfo] = field(default_factory=list)
    subtitle_tracks: list[TrackInfo] = field(default_factory=list)


def normalize_output_format(value: Optional[str]) -> Optional[str]:
    """Validate a stored/UI value; unknown values become no conversion."""
    if not value or value == "original":
        return None
    return value if value in _MAX_EDGE_BY_FORMAT else None


def is_video_name(name: str) -> bool:
    ext = os.path.splitext(name.rsplit("/", 1)[-1])[1].lstrip(".").lower()
    return ext in VIDEO_EXTENSIONS


def _audio_track_copyable(track: streaming.AudioTrack) -> bool:
    """True when this one track is already browser-compatible AAC ≤ 2ch."""
    if (track.codec or "").lower() != "aac":
        return False
    # Unknown channel layout is treated as non-stereo so the output is always
    # an explicit 2-channel AAC track.
    return track.channels is not None and track.channels <= CONVERT_AUDIO_CHANNELS


def _audio_is_stereo_aac(info: streaming.ProbeInfo) -> bool:
    """True only when *every* audio track can be copied unchanged."""
    if not info.has_audio:
        return True
    if not info.audio_streams:
        return (info.audio_codec or "").lower() == "aac"
    return all(_audio_track_copyable(track) for track in info.audio_streams)


def _is_convertible_subtitle(track: streaming.SubtitleTrack) -> bool:
    return not track.bitmap and (track.codec or "").lower() in _CONVERTIBLE_SUBTITLE_CODECS


def _can_copy_video(info: streaming.ProbeInfo) -> bool:
    if (info.video_codec or "").lower() != "h264":
        return False
    return not info.pix_fmt or info.pix_fmt in _H264_COPY_PIX_FMTS


def _scale_filter(info: streaming.ProbeInfo, max_edge: Optional[int]) -> Optional[str]:
    """Return an exact, even-dimension scale filter; never upscale."""
    if not max_edge or not info.width or not info.height:
        return None
    width, height = info.width, info.height
    if max(width, height) <= max_edge:
        return None

    if width >= height:
        out_w = max_edge
        out_h = round(height * out_w / width)
    else:
        out_h = max_edge
        out_w = round(width * out_h / height)

    out_w = max(2, out_w - (out_w % 2))
    out_h = max(2, out_h - (out_h % 2))
    if out_w >= width and out_h >= height:
        return None
    return f"scale={out_w}:{out_h}:flags=lanczos"


def plan_conversion(
    info: Optional[streaming.ProbeInfo],
    target: Optional[str],
    source_name: str = "",
) -> ConversionPlan:
    """Decide skip/remux/transcode from a probe result.

    Pure and ffmpeg-free so the decision matrix is unit-testable.
    """
    target = normalize_output_format(target)
    if target is None:
        return ConversionPlan("skip", reason="no conversion requested")
    if info is None or not info.has_video:
        return ConversionPlan("skip", reason="not a video file")

    max_edge = _MAX_EDGE_BY_FORMAT[target]
    scale = _scale_filter(info, max_edge)
    copy_video = _can_copy_video(info)
    copy_audio = _audio_is_stereo_aac(info)
    ext = os.path.splitext(source_name)[1].lstrip(".").lower()
    container_ok = ext in _MP4_VIDEO_EXTENSIONS

    if info.audio_streams:
        audio_tracks = tuple(
            AudioTrackPlan(
                stream_index=track.index,
                copy=_audio_track_copyable(track),
                codec=track.codec,
                channels=track.channels,
                language=track.language,
                title=track.title,
                default=track.default,
            )
            for track in info.audio_streams
        )
    elif info.audio_index is not None:
        # Older/cached probe payloads may only carry the primary audio stream.
        audio_tracks = (
            AudioTrackPlan(
                stream_index=info.audio_index,
                copy=_audio_is_stereo_aac(info),
                codec=info.audio_codec,
                default=True,
            ),
        )
    else:
        audio_tracks = ()
    subtitle_tracks = tuple(
        SubtitleTrackPlan(
            stream_index=track.index,
            codec=track.codec,
            language=track.language,
            title=track.title,
            default=track.default,
            forced=track.forced,
        )
        for track in info.subtitle_streams
        if _is_convertible_subtitle(track)
    )

    if copy_video and container_ok and copy_audio and scale is None and not info.is_hdr:
        return ConversionPlan(
            "skip",
            copy_audio=copy_audio,
            audio_tracks=audio_tracks,
            subtitle_tracks=subtitle_tracks,
            reason="already browser-compatible MP4",
        )

    # Video copy is cheap, but HDR must be tone-mapped and a downscale forces a
    # re-encode anyway.
    if copy_video and scale is None and not info.is_hdr:
        why = "remux to MP4"
        if not copy_audio:
            why += " + AAC audio"
        if len(audio_tracks) > 1:
            why += f" + {len(audio_tracks)} audio tracks"
        if subtitle_tracks:
            why += f" + {len(subtitle_tracks)} subtitle tracks"
        return ConversionPlan(
            "remux",
            scale_filter=None,
            tonemap=False,
            copy_audio=copy_audio,
            audio_tracks=audio_tracks,
            subtitle_tracks=subtitle_tracks,
            reason=why,
        )

    why = "transcode"
    if info.is_hdr:
        why += " + HDR tone-map"
    if scale is not None:
        why += " + downscale"
    if copy_audio:
        why += " (copy audio)"
    elif len(audio_tracks) > 1:
        why += f" + {len(audio_tracks)} audio tracks"
    if subtitle_tracks:
        why += f" + {len(subtitle_tracks)} subtitle tracks"
    native_budget = target == OUTPUT_MP4_NATIVE
    return ConversionPlan(
        "transcode",
        scale_filter=scale,
        tonemap=info.is_hdr,
        copy_audio=copy_audio,
        audio_tracks=audio_tracks,
        subtitle_tracks=subtitle_tracks,
        max_rate=CONVERT_MAX_RATE_NATIVE if native_budget else CONVERT_MAX_RATE,
        max_bufsize=(
            CONVERT_MAX_BUFSIZE_NATIVE if native_budget else CONVERT_MAX_BUFSIZE
        ),
        reason=why,
    )


# ── ffmpeg filter availability ────────────────────────────────────────────────

_filter_cache: Optional[set[str]] = None
_filter_lock = threading.Lock()


def _available_filters() -> set[str]:
    global _filter_cache
    with _filter_lock:
        if _filter_cache is not None:
            return _filter_cache
        ffmpeg = shutil.which("ffmpeg") or "ffmpeg"
        try:
            result = subprocess.run(
                [ffmpeg, "-hide_banner", "-filters"],
                capture_output=True,
                text=True,
                timeout=20,
            )
            text = (result.stdout or "") + (result.stderr or "")
        except (OSError, subprocess.SubprocessError):
            text = ""
        _filter_cache = {
            name
            for name in ("libplacebo", "zscale", "tonemap")
            if re.search(rf"\b{name}\b", text)
        }
        return _filter_cache


def _tonemap_filter() -> str:
    """HDR → SDR BT.709 chain, preferring libplacebo when available."""
    filters = _available_filters()
    if "libplacebo" in filters:
        return (
            "libplacebo=tonemapping=bt.2390:colorspace=bt709:"
            "color_primaries=bt709:color_trc=bt709,format=yuv420p"
        )
    if "zscale" in filters and "tonemap" in filters:
        return (
            "zscale=t=linear:npl=100,format=gbrpf32le,"
            "zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
            "zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
        )
    logger.log(
        "warning",
        "HDR source but this ffmpeg lacks libplacebo/zscale — colours may look washed out",
    )
    return "format=yuv420p"


def _video_encoder_args(plan: ConversionPlan) -> list[str]:
    """H.264 encoder args for a stored file (higher quality than HLS)."""
    encoder_name, _ = streaming.video_encoder()
    if encoder_name == "h264_nvenc":
        return [
            "-c:v", "h264_nvenc",
            "-preset", "p4",
            "-rc", "vbr",
            "-cq", str(CONVERT_CRF),
            "-b:v", "0",
            "-maxrate", plan.max_rate,
            "-bufsize", plan.max_bufsize,
            "-pix_fmt", "yuv420p",
        ]
    return [
        "-c:v", "libx264",
        "-preset", CONVERT_PRESET,
        "-crf", str(CONVERT_CRF),
        "-maxrate", plan.max_rate,
        "-bufsize", plan.max_bufsize,
        "-pix_fmt", "yuv420p",
        "-profile:v", "high",
    ]


def _build_command(
    source: str,
    output: str,
    plan: ConversionPlan,
    info: Optional[streaming.ProbeInfo] = None,
) -> list[str]:
    ffmpeg = shutil.which("ffmpeg") or "ffmpeg"
    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-i", source]

    # Keep the primary video stream, every audio stream, and every convertible
    # text subtitle stream. Image subtitles (PGS/VobSub/DVB) cannot be stored as
    # selectable MP4 text tracks, so they are left out (they could only be
    # burned into the picture).
    if info is not None and info.video_index is not None:
        cmd += ["-map", f"0:{info.video_index}"]
    else:
        cmd += ["-map", "0:v:0"]

    if plan.audio_tracks:
        for track in plan.audio_tracks:
            cmd += ["-map", f"0:{track.stream_index}"]
    else:
        cmd += ["-map", "0:a:0?"]

    for track in plan.subtitle_tracks:
        cmd += ["-map", f"0:{track.stream_index}"]

    cmd += ["-dn", "-map_metadata", "0", "-map_chapters", "0"]

    if plan.action == "remux":
        cmd += ["-c:v", "copy"]
    else:
        cmd += _video_encoder_args(plan)
        filters: list[str] = []
        if plan.scale_filter:
            filters.append(plan.scale_filter)
        if plan.tonemap:
            filters.append(_tonemap_filter())
        if filters:
            cmd += ["-vf", ",".join(filters)]
        if plan.tonemap:
            cmd += [
                "-color_primaries", "bt709",
                "-color_trc", "bt709",
                "-colorspace", "bt709",
            ]

    if plan.audio_tracks:
        # Per-stream codec choice: copy already-compatible AAC stereo tracks and
        # encode everything else to AAC stereo. This preserves dual-audio files
        # without re-encoding tracks that are already browser-safe.
        for ordinal, track in enumerate(plan.audio_tracks):
            if track.copy:
                cmd += [f"-c:a:{ordinal}", "copy"]
            else:
                cmd += [
                    f"-c:a:{ordinal}", "aac",
                    f"-b:a:{ordinal}", CONVERT_AUDIO_BITRATE,
                    f"-ac:{ordinal}", str(CONVERT_AUDIO_CHANNELS),
                ]
            if track.language:
                cmd += [f"-metadata:s:a:{ordinal}", f"language={track.language}"]
            if track.title:
                cmd += [f"-metadata:s:a:{ordinal}", f"title={track.title}"]
            cmd += [
                f"-disposition:a:{ordinal}",
                "default" if track.default else "0",
            ]
    elif plan.copy_audio:
        cmd += ["-c:a", "copy"]
    else:
        cmd += [
            "-c:a", "aac",
            "-b:a", CONVERT_AUDIO_BITRATE,
            "-ac", str(CONVERT_AUDIO_CHANNELS),
        ]

    if plan.subtitle_tracks:
        cmd += ["-c:s", "mov_text"]
        for ordinal, track in enumerate(plan.subtitle_tracks):
            if track.language:
                cmd += [f"-metadata:s:s:{ordinal}", f"language={track.language}"]
            if track.title:
                cmd += [f"-metadata:s:s:{ordinal}", f"title={track.title}"]
            disposition = []
            if track.default:
                disposition.append("default")
            if track.forced:
                disposition.append("forced")
            cmd += [
                f"-disposition:s:{ordinal}",
                "+".join(disposition) if disposition else "0",
            ]
    else:
        cmd += ["-sn"]

    cmd += [
        "-movflags", "+faststart",
        "-max_muxing_queue_size", "1024",
        "-progress", "pipe:1",
        "-nostats",
        "-f", "mp4",
        output,
    ]
    return cmd


# ── ffmpeg execution ──────────────────────────────────────────────────────────


def _parse_time_seconds(value: str) -> Optional[float]:
    value = value.strip()
    if not value:
        return None
    try:
        return float(value)
    except ValueError:
        pass
    # HH:MM:SS.ffffff
    parts = value.split(":")
    if len(parts) != 3:
        return None
    try:
        return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
    except ValueError:
        return None


def _run_ffmpeg(
    cmd: list[str],
    duration: Optional[float],
    on_progress: Optional[Callable[[float, Optional[str]], None]],
    should_cancel: Optional[Callable[[], bool]],
    log_path: str,
) -> None:
    last_report = 0.0
    last_pct = 0.0
    speed: Optional[str] = None

    with open(log_path, "wb") as log_file:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=log_file,
            text=True,
            bufsize=1,
        )
        try:
            for raw in proc.stdout:  # type: ignore[union-attr]
                if should_cancel and should_cancel():
                    proc.kill()
                    raise TranscodeCancelled("Cancelled by user")

                line = raw.strip()
                if not line or "=" not in line:
                    continue
                key, _, value = line.partition("=")
                if key == "speed":
                    speed = value or None
                elif key in {"out_time_us", "out_time_ms"}:
                    # ffmpeg names both fields "microseconds" in practice,
                    # even though out_time_ms sounds like milliseconds.
                    seconds = _parse_time_seconds(value)
                    if seconds is not None and duration and duration > 0:
                        seconds = seconds / 1_000_000
                        last_pct = min(99.0, max(0.0, seconds / duration * 100))
                elif key == "out_time":
                    seconds = _parse_time_seconds(value)
                    if seconds is not None and duration and duration > 0:
                        last_pct = min(99.0, max(0.0, seconds / duration * 100))

                now = time.time()
                if now - last_report >= CONVERT_PROGRESS_EVERY:
                    last_report = now
                    if on_progress:
                        on_progress(last_pct, speed)
                    logger.log(
                        "info",
                        f"🎞️  Converting {last_pct:.1f}%"
                        + (f" | {speed}" if speed else ""),
                    )
            proc.wait()
        except BaseException:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            raise

    if proc.returncode != 0:
        detail = _log_tail(log_path)
        raise TranscodeError(
            "ffmpeg conversion failed"
            + (f": {detail}" if detail else f" (exit {proc.returncode})")
        )

    if on_progress:
        on_progress(100.0, speed)


def _log_tail(path: str, limit: int = 600) -> str:
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - limit))
            return handle.read().decode("utf-8", "replace").strip()
    except OSError:
        return ""


def _final_mp4_name(source: str) -> str:
    stem = os.path.splitext(os.path.basename(source))[0] or "download"
    return f"{stem}.mp4"


def _subtitle_sidecar_name(stem: str, track: streaming.SubtitleTrack) -> str:
    language = re.sub(r"[^A-Za-z0-9_-]+", "_", track.language or "und") or "und"
    return f"{stem}.track{track.index}.{language}.vtt"


def _run_subtitle_extraction(source: str, stream_index: int, path: str) -> bool:
    """Extract one text subtitle stream to a standalone WebVTT file."""
    ffmpeg = shutil.which("ffmpeg") or "ffmpeg"
    partial = f"{path}.part"
    try:
        os.remove(partial)
    except OSError:
        pass

    cmd = [
        ffmpeg, "-hide_banner", "-nostdin", "-y",
        "-i", source,
        "-map", f"0:{stream_index}",
        "-vn", "-an", "-dn",
        "-c:s", "webvtt",
        "-f", "webvtt",
        partial,
    ]
    try:
        result = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            timeout=180,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.log(
            "warning",
            f"Could not extract subtitle stream {stream_index}: {exc}",
        )
        try:
            os.remove(partial)
        except OSError:
            pass
        return False

    if result.returncode != 0 or not os.path.isfile(partial) or os.path.getsize(partial) == 0:
        detail = (result.stderr or "").strip()[-400:]
        logger.log(
            "warning",
            f"ffmpeg could not extract subtitle stream {stream_index}"
            + (f": {detail}" if detail else ""),
        )
        try:
            os.remove(partial)
        except OSError:
            pass
        return False

    try:
        os.replace(partial, path)
    except OSError as exc:
        logger.log("warning", f"Could not publish subtitle sidecar: {exc}")
        try:
            os.remove(partial)
        except OSError:
            pass
        return False
    return True


def _extract_text_subtitles(
    source: str,
    info: streaming.ProbeInfo,
    output_dir: str,
    stem: str,
) -> dict[int, str]:
    """Write one WebVTT sidecar per convertible text subtitle stream.

    Returns ``{source_stream_index: path}``. Bitmap subtitles and codecs that
    ffmpeg cannot convert are skipped. Failures are logged and never fail the
    download: the MP4 still contains the text track, and the dashboard simply
    does not offer that sidecar.
    """
    paths: dict[int, str] = {}
    for track in info.subtitle_streams:
        if not _is_convertible_subtitle(track):
            continue
        path = os.path.join(output_dir, _subtitle_sidecar_name(stem, track))
        if _run_subtitle_extraction(source, track.index, path):
            paths[track.index] = path
            logger.log(
                "info",
                f"Extracted subtitle sidecar: {os.path.basename(path)}",
            )
    return paths


def _audio_reports(
    info: streaming.ProbeInfo,
    plan: ConversionPlan,
) -> list[TrackInfo]:
    reports: list[TrackInfo] = []
    for ordinal, track in enumerate(plan.audio_tracks):
        reports.append(
            TrackInfo(
                index=ordinal,
                stream_index=track.stream_index,
                codec=track.codec if track.copy else "aac",
                channels=track.channels if track.copy else CONVERT_AUDIO_CHANNELS,
                language=track.language,
                title=track.title,
                default=track.default,
            )
        )
    return reports


def _subtitle_reports(
    info: streaming.ProbeInfo,
    plan: ConversionPlan,
    sidecar_paths: dict[int, str],
) -> list[TrackInfo]:
    """Report usable text sidecars plus bitmap tracks (for the "unsupported" note)."""
    convertible = {track.stream_index for track in plan.subtitle_tracks}
    reports: list[TrackInfo] = []
    ordinal = 0
    for track in info.subtitle_streams:
        if track.bitmap:
            reports.append(
                TrackInfo(
                    index=ordinal,
                    stream_index=track.index,
                    codec=track.codec,
                    language=track.language,
                    title=track.title,
                    default=track.default,
                    forced=track.forced,
                    bitmap=True,
                )
            )
            ordinal += 1
            continue
        if track.index not in convertible:
            continue
        sidecar = sidecar_paths.get(track.index)
        if not sidecar:
            continue
        reports.append(
            TrackInfo(
                index=ordinal,
                stream_index=track.index,
                codec=track.codec,
                language=track.language,
                title=track.title,
                default=track.default,
                forced=track.forced,
                sidecar_path=sidecar,
            )
        )
        ordinal += 1
    return reports


def convert_file(
    source: str,
    target: Optional[str],
    *,
    on_progress: Optional[Callable[[float, Optional[str]], None]] = None,
    should_cancel: Optional[Callable[[], bool]] = None,
) -> ConversionOutput:
    """Convert/remux ``source`` when needed.

    Returns a :class:`ConversionOutput` with the final path/name and metadata
    for every preserved audio track and every usable text subtitle sidecar.
    When no conversion is needed (or the target is null), the source path/name
    is returned unchanged.
    """
    target = normalize_output_format(target)
    source_name = os.path.basename(source)
    if target is None:
        return ConversionOutput(source, source_name)
    if not os.path.isfile(source):
        raise TranscodeError(f"File to convert does not exist: {source_name}")
    if shutil.which("ffprobe") is None or shutil.which("ffmpeg") is None:
        raise TranscodeError("ffmpeg/ffprobe is not installed on this worker")

    info = streaming.probe_source(source)
    if info is None:
        # A failed probe is not the same as "already compatible"; the user
        # asked for a specific output and silently uploading the original
        # would leave them with an unplayable file.
        raise TranscodeError(f"Could not inspect {source_name} with ffprobe")
    plan = plan_conversion(info, target, source_name)
    stem = os.path.splitext(source_name)[0] or "download"
    output_dir = os.path.dirname(source) or "."
    audio_reports = _audio_reports(info, plan)

    if plan.action == "skip":
        logger.log(
            "info",
            f"Conversion skipped for {source_name}: {plan.reason}",
        )
        # Even when the MP4 is already browser-compatible, extract text
        # subtitles so Cloud Watch can offer them as selectable sidecars.
        sidecar_paths = _extract_text_subtitles(source, info, output_dir, stem)
        return ConversionOutput(
            source,
            source_name,
            audio_tracks=audio_reports,
            subtitle_tracks=_subtitle_reports(info, plan, sidecar_paths),
        )

    try:
        input_size = os.path.getsize(source)
    except OSError:
        input_size = 0
    if input_size:
        free = shutil.disk_usage(os.path.dirname(source) or ".").free
        required = int(input_size * CONVERT_DISK_HEADROOM)
        if free < required:
            raise TranscodeError(
                "Not enough free disk space to convert: "
                f"need {required / 1024 / 1024:.0f} MB, "
                f"have {free / 1024 / 1024:.0f} MB"
            )

    work_dir = os.path.join(os.path.dirname(source) or ".", CONVERT_DIR_NAME)
    os.makedirs(work_dir, exist_ok=True)
    final_name = _final_mp4_name(source)
    output_path = os.path.join(work_dir, final_name)
    log_path = os.path.join(work_dir, f".{final_name}.log")
    for path in (output_path, log_path):
        try:
            os.remove(path)
        except OSError:
            pass

    logger.log(
        "info",
        f"Converting {source_name} → {final_name} ({plan.reason})",
    )
    cmd = _build_command(source, output_path, plan, info)
    try:
        _run_ffmpeg(
            cmd, info.duration if info else None, on_progress, should_cancel, log_path
        )
    except TranscodeError:
        if not plan.subtitle_tracks:
            raise
        # A malformed/unsupported subtitle stream should not fail the whole
        # download. Retry with the video and audio tracks only; sidecar
        # extraction below may still make the text available in Cloud Watch.
        logger.log(
            "warning",
            "Conversion failed while muxing subtitles; retrying without "
            "embedded subtitle tracks",
        )
        try:
            os.remove(output_path)
        except OSError:
            pass
        fallback_plan = replace(
            plan,
            subtitle_tracks=(),
            reason=f"{plan.reason} (subtitles dropped from MP4)",
        )
        cmd = _build_command(source, output_path, fallback_plan, info)
        _run_ffmpeg(
            cmd, info.duration if info else None, on_progress, should_cancel, log_path
        )

    if not os.path.isfile(output_path) or os.path.getsize(output_path) <= 0:
        raise TranscodeError("ffmpeg reported success but produced no output file")

    # Extract text subtitles from the source before it is replaced. The sidecar
    # files sit next to the final MP4 so the downloader can upload them.
    sidecar_paths = _extract_text_subtitles(source, info, output_dir, stem)

    # Replace the original in place. The converted file lives in a sibling
    # directory, so removing the source first cannot delete the output.
    final_path = os.path.join(os.path.dirname(source) or ".", final_name)
    try:
        os.remove(source)
    except OSError:
        pass
    os.replace(output_path, final_path)

    try:
        os.remove(log_path)
    except OSError:
        pass
    try:
        os.rmdir(work_dir)
    except OSError:
        pass

    logger.log(
        "info",
        f"Conversion finished: {final_name} ({os.path.getsize(final_path):,} bytes)",
    )
    return ConversionOutput(
        final_path,
        final_name,
        audio_tracks=audio_reports,
        subtitle_tracks=_subtitle_reports(info, plan, sidecar_paths),
    )
