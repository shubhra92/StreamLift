"""
Worker configuration — resolved from CLI flags plus the backend bootstrap
config (/api/worker/config) at startup. No .env file needed; the user just
runs the one-liner from the UI.
"""

import os
import time
from dataclasses import dataclass
from typing import Literal

# Process start time — used for uptime calculation in heartbeat and SSE stream
START_TIME = time.time()

ComputeType      = Literal["low", "medium", "high"]
DownloadLocation = Literal["local", "mega"]
TunnelProvider   = Literal["pinggy", "serveo", "zrok"]

COMPUTE_CONFIG = {
    "low":    {"max_cpu_pct": 25,  "chunk_size": 512  * 1024},   # 512 KB
    "medium": {"max_cpu_pct": 50,  "chunk_size": 1024 * 1024},   # 1 MB
    "high":   {"max_cpu_pct": 100, "chunk_size": 2048 * 1024},   # 2 MB
}

MAX_RETRIES        = 3
RETRY_DELAY        = 5    # seconds, multiplied by attempt number
MAX_LOG_QUEUE      = 50
HEARTBEAT_INTERVAL = 8    # background heartbeat thread interval (seconds)
SERVER_PORT        = 8000

# ── On-demand media playback (Watch page) ────────────────────────────────────
HLS_SEGMENT_SECONDS  = 6      # VOD segment length for transcoded playback
HLS_BATCH_SEGMENTS   = 20     # segments one background encoder run produces (120s)
HLS_SEGMENT_WAIT     = 20     # max seconds an HTTP request waits for a segment
HLS_IDLE_TIMEOUT     = 10 * 60  # seconds before unwatched playback artifacts are removed
HLS_MAX_CONCURRENT   = 2      # concurrent playback ffmpeg jobs (downloads win)
HLS_SEGMENT_TIMEOUT  = 120    # max seconds without a completed segment before a batch is killed
HLS_TRANSCODE_PRESET = "ultrafast"  # transcode is a last resort; speed wins
HLS_TRANSCODE_CRF    = 23
HLS_AUDIO_BITRATE    = "128k"
HLS_MAX_RATE         = "5M"   # cap the transcode bitrate so playback never starves the tunnel
HLS_MAX_BUFSIZE      = "10M"
PLAYBACK_DIR_NAME    = ".playback"  # worker-side playback workspace

# ── Stored-download conversion (MEGA workers → browser-playable MP4) ─────────
# Applied once, after the download finishes and before the MEGA upload. The
# output is H.264 8-bit yuv420p + AAC-LC stereo + faststart so browsers and
# the Cloud Watch page can play it without a worker-side transcode later.
CONVERT_DIR_NAME        = ".convert"
CONVERT_PRESET          = "veryfast"
CONVERT_CRF             = 21
CONVERT_AUDIO_BITRATE   = "160k"
CONVERT_AUDIO_CHANNELS  = 2
CONVERT_MAX_RATE        = "12M"
CONVERT_MAX_BUFSIZE     = "24M"
# Original-resolution conversions may keep 4K, so give the encoder more room.
CONVERT_MAX_RATE_NATIVE = "25M"
CONVERT_MAX_BUFSIZE_NATIVE = "50M"
CONVERT_1080_MAX_EDGE   = 1920   # long edge; works for landscape and portrait
CONVERT_720_MAX_EDGE    = 1280
CONVERT_PROGRESS_EVERY  = 5      # seconds between live conversion log lines
CONVERT_DISK_HEADROOM   = 1.15   # require free > input size * this

# Playback pre-roll / prefetch. The first batch is started as soon as a video
# rendition playlist is requested (not when the first segment is requested),
# and the next batch starts when the previous one finishes so the encoder
# stays ahead of the player instead of being driven request-by-request.
HLS_PREROLL_SEGMENTS = HLS_BATCH_SEGMENTS       # 20 segments = 120 s
HLS_PREFETCH_AHEAD   = HLS_BATCH_SEGMENTS       # keep up to 240 s ahead
HLS_PREFETCH_IDLE    = 60                       # stop prefetching after 60 s idle

# Re-encoded HLS renditions never upscale and are capped here so 4K sources
# stay watchable on small CPUs. The original-quality rendition is stream-copied
# and is not subject to this cap. Override with
# STREAMLIFT_PLAYBACK_MAX_HEIGHT (e.g. 2160) if the worker can handle it.
def _playback_max_height() -> int:
    try:
        value = int(os.environ.get("STREAMLIFT_PLAYBACK_MAX_HEIGHT", "") or 0)
    except ValueError:
        value = 0
    return value if value > 0 else 1080

HLS_MAX_HEIGHT = _playback_max_height()

# ── Pre-rendered HLS (Watch page "Pre-render" action) ────────────────────────
# A pre-render transcodes the whole file once and stores complete HLS segments
# on the worker disk. Playback then only serves files: no encoder, no CPU.
# Renders live outside the playback workspace so the idle-session reaper never
# touches them. They survive a graceful worker restart but not the worker VM.
RENDERS_DIR_NAME       = ".renders"
RENDER_POLL_SECONDS    = 0.5   # job progress poll interval
RENDER_DISK_HEADROOM   = 1.25  # require free > estimate * this before starting
RENDER_BUSY_RETRIES    = 3     # retries when live playback holds every encoder slot


@dataclass
class WorkerConfig:
    worker_id:         str
    auth_token:        str
    api_base_url:      str
    compute_type:      ComputeType
    download_location: DownloadLocation
    # When False, the worker records logs for the dashboard but does not print
    # them to the console. Set from the per-worker toggle in the UI.
    console_logs:      bool = True
    pinggy_token:      str = ""
    tunnel_provider:   TunnelProvider = "pinggy"
    # zrok: account token from myzrok.io
    zrok_token:        str = ""
    # Set when the user clicks "Restart tunnel" in the dashboard. The worker
    # compares it on every heartbeat and hot-swaps the tunnel when it changes.
    tunnel_restart_nonce: str = ""
    mega_email:        str = ""
    mega_password:     str = ""
    worker_version:    str = "1.1.0"
    server_port:       int = SERVER_PORT

    @property
    def chunk_size(self) -> int:
        return COMPUTE_CONFIG[self.compute_type]["chunk_size"]
