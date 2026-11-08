"""Decision-matrix tests for stored-download conversion (transcode.py).

These tests never run ffmpeg: they only exercise the pure planning helpers and
the command builder with a stubbed encoder choice.
"""

import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from streamlift_worker import streaming, transcode  # noqa: E402


def make_info(
    *,
    video_codec="h264",
    pix_fmt="yuv420p",
    width=1920,
    height=1080,
    audio_codec="aac",
    audio_channels=2,
    audio_tracks=None,
    subtitle_tracks=None,
    color_transfer=None,
    color_primaries=None,
    duration=120.0,
):
    if audio_tracks is None:
        audio_tracks = (
            [
                streaming.AudioTrack(
                    index=1,
                    codec=audio_codec,
                    channels=audio_channels,
                    language="eng",
                    default=True,
                )
            ]
            if audio_codec
            else []
        )
    return streaming.ProbeInfo(
        video_index=0,
        audio_index=audio_tracks[0].index if audio_tracks else None,
        video_codec=video_codec,
        audio_codec=audio_codec,
        duration=duration,
        width=width,
        height=height,
        pix_fmt=pix_fmt,
        audio_streams=audio_tracks,
        subtitle_streams=subtitle_tracks or [],
        color_transfer=color_transfer,
        color_primaries=color_primaries,
    )


def flag_values(cmd, flag):
    return [cmd[i + 1] for i, token in enumerate(cmd) if token == flag]


def test_normalize_output_format():
    assert transcode.normalize_output_format(None) is None
    assert transcode.normalize_output_format("original") is None
    assert transcode.normalize_output_format("bogus") is None
    assert transcode.normalize_output_format("mp4-1080") == "mp4-1080"
    assert transcode.normalize_output_format("mp4-720") == "mp4-720"
    assert transcode.normalize_output_format("mp4-native") == "mp4-native"


def test_is_video_name():
    assert transcode.is_video_name("movie.mkv")
    assert transcode.is_video_name("MOVIE.MP4")
    assert transcode.is_video_name("folder/movie.webm")
    assert not transcode.is_video_name("subtitles.srt")
    assert not transcode.is_video_name("archive.zip")
    assert not transcode.is_video_name("no-extension")


def test_compatible_mp4_skips():
    info = make_info()
    plan = transcode.plan_conversion(info, "mp4-1080", "movie.mp4")
    assert plan.action == "skip"


def test_compatible_mp4_with_multiple_aac_stereo_tracks_skips():
    info = make_info(
        audio_tracks=[
            streaming.AudioTrack(index=1, codec="aac", channels=2, language="eng"),
            streaming.AudioTrack(index=2, codec="aac", channels=1, language="jpn"),
        ]
    )
    plan = transcode.plan_conversion(info, "mp4-1080", "movie.mp4")
    assert plan.action == "skip"
    assert plan.copy_audio is True
    assert len(plan.audio_tracks) == 2


def test_one_incompatible_audio_track_prevents_skip():
    info = make_info(
        audio_tracks=[
            streaming.AudioTrack(index=1, codec="aac", channels=2, language="eng"),
            streaming.AudioTrack(index=2, codec="ac3", channels=6, language="jpn"),
        ]
    )
    plan = transcode.plan_conversion(info, "mp4-1080", "movie.mp4")
    assert plan.action == "remux"
    assert plan.copy_audio is False
    assert [track.copy for track in plan.audio_tracks] == [True, False]


def test_mkv_h264_stereo_aac_remuxes():
    info = make_info()
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mkv")
    assert plan.action == "remux"
    assert plan.copy_audio is True
    assert plan.scale_filter is None


def test_mkv_h264_surround_audio_transcodes_audio_only():
    info = make_info(audio_codec="ac3", audio_channels=6)
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mkv")
    assert plan.action == "remux"
    assert plan.copy_audio is False


def test_unknown_audio_channels_are_reencoded_to_stereo():
    info = make_info(audio_codec="aac", audio_channels=None)
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mp4")
    assert plan.action == "remux"
    assert plan.copy_audio is False


def test_hevc_4k_downscales_to_1080_and_720():
    info = make_info(video_codec="hevc", pix_fmt="yuv420p10le", width=3840, height=2160)
    plan_1080 = transcode.plan_conversion(info, "mp4-1080", "movie.mkv")
    plan_720 = transcode.plan_conversion(info, "mp4-720", "movie.mkv")
    native = transcode.plan_conversion(info, "mp4-native", "movie.mkv")

    assert plan_1080.action == "transcode"
    assert plan_1080.scale_filter == "scale=1920:1080:flags=lanczos"
    assert plan_720.scale_filter == "scale=1280:720:flags=lanczos"
    assert native.action == "transcode"
    assert native.scale_filter is None


def test_h264_4k_is_transcoded_when_downscaling():
    info = make_info(width=3840, height=2160)
    plan = transcode.plan_conversion(info, "mp4-1080", "movie.mp4")
    assert plan.action == "transcode"
    assert plan.scale_filter == "scale=1920:1080:flags=lanczos"


def test_portrait_4k_uses_long_edge():
    info = make_info(width=2160, height=3840)
    plan = transcode.plan_conversion(info, "mp4-1080", "movie.mkv")
    assert plan.scale_filter == "scale=1080:1920:flags=lanczos"


def test_small_source_is_never_upscaled():
    info = make_info(width=1280, height=720)
    plan = transcode.plan_conversion(info, "mp4-1080", "movie.mkv")
    assert plan.action == "remux"
    assert plan.scale_filter is None


def test_hdr_forces_transcode_and_tonemap():
    info = make_info(
        video_codec="hevc",
        pix_fmt="yuv420p10le",
        color_transfer="smpte2084",
        color_primaries="bt2020",
    )
    plan = transcode.plan_conversion(info, "mp4-1080", "movie.mkv")
    assert plan.action == "transcode"
    assert plan.tonemap is True


def test_ten_bit_h264_is_not_copied():
    info = make_info(pix_fmt="yuv420p10le")
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mp4")
    assert plan.action == "transcode"
    assert plan.tonemap is False


def test_non_video_and_missing_probe_skip():
    assert transcode.plan_conversion(None, "mp4-1080", "file.bin").action == "skip"
    audio_only = streaming.ProbeInfo(
        video_index=None,
        audio_index=0,
        video_codec=None,
        audio_codec="aac",
        duration=10.0,
    )
    assert transcode.plan_conversion(audio_only, "mp4-1080", "song.m4a").action == "skip"


def test_convert_file_fails_when_probe_fails(tmp_path, monkeypatch):
    source = tmp_path / "movie.mkv"
    source.write_bytes(b"not a real video")
    monkeypatch.setattr(transcode.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(transcode.streaming, "probe_source", lambda path: None)

    with pytest.raises(transcode.TranscodeError, match="ffprobe"):
        transcode.convert_file(str(source), "mp4-1080")

    assert source.exists(), "the original file must not be removed when probing fails"


def test_build_command_remux_copies_video_and_faststart():
    plan = transcode.ConversionPlan("remux", copy_audio=True)
    cmd = transcode._build_command("in.mkv", "out.mp4", plan)
    assert "-c:v" in cmd and cmd[cmd.index("-c:v") + 1] == "copy"
    assert "-movflags" in cmd and cmd[cmd.index("-movflags") + 1] == "+faststart"
    assert "-c:a" in cmd and cmd[cmd.index("-c:a") + 1] == "copy"


def test_build_command_transcode_uses_h264_aac_and_tonemap(monkeypatch):
    monkeypatch.setattr(transcode.streaming, "video_encoder", lambda: ("libx264", ()))
    monkeypatch.setattr(transcode, "_available_filters", lambda: {"libplacebo"})
    plan = transcode.ConversionPlan(
        "transcode",
        scale_filter="scale=1920:1080:flags=lanczos",
        tonemap=True,
        copy_audio=False,
    )
    cmd = transcode._build_command("in.mkv", "out.mp4", plan)
    assert "-c:v" in cmd and cmd[cmd.index("-c:v") + 1] == "libx264"
    assert "-c:a" in cmd and cmd[cmd.index("-c:a") + 1] == "aac"
    assert "-ac" in cmd and cmd[cmd.index("-ac") + 1] == "2"
    assert "-vf" in cmd
    vf = cmd[cmd.index("-vf") + 1]
    assert "scale=1920:1080" in vf
    assert "libplacebo" in vf
    assert "-color_primaries" in cmd and cmd[cmd.index("-color_primaries") + 1] == "bt709"


def test_probe_without_audio_streams_still_maps_primary_audio():
    info = streaming.ProbeInfo(
        video_index=0,
        audio_index=1,
        video_codec="h264",
        audio_codec="aac",
        duration=10.0,
        width=1920,
        height=1080,
        pix_fmt="yuv420p",
    )
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mkv")
    assert plan.action == "remux"
    assert len(plan.audio_tracks) == 1
    assert plan.audio_tracks[0].stream_index == 1
    assert plan.audio_tracks[0].copy is True


def test_multi_audio_command_maps_every_track_with_per_stream_codecs(monkeypatch):
    monkeypatch.setattr(transcode.streaming, "video_encoder", lambda: ("libx264", ()))
    info = make_info(
        audio_tracks=[
            streaming.AudioTrack(
                index=1, codec="aac", channels=2, language="eng", title="English", default=True
            ),
            streaming.AudioTrack(
                index=2, codec="ac3", channels=6, language="jpn", title="Japanese"
            ),
        ]
    )
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mkv")
    cmd = transcode._build_command("in.mkv", "out.mp4", plan, info)

    maps = flag_values(cmd, "-map")
    assert "0:0" in maps
    assert "0:1" in maps and "0:2" in maps
    assert cmd[cmd.index("-c:a:0") + 1] == "copy"
    assert cmd[cmd.index("-c:a:1") + 1] == "aac"
    assert cmd[cmd.index("-b:a:1") + 1] == transcode.CONVERT_AUDIO_BITRATE
    assert cmd[cmd.index("-ac:1") + 1] == "2"
    assert cmd[cmd.index("-metadata:s:a:0") + 1] == "language=eng"
    assert cmd[cmd.index("-metadata:s:a:0") + 3] == "title=English"
    assert cmd[cmd.index("-metadata:s:a:1") + 1] == "language=jpn"
    assert cmd[cmd.index("-disposition:a:0") + 1] == "default"
    assert cmd[cmd.index("-disposition:a:1") + 1] == "0"


def test_text_subtitles_are_mapped_and_bitmap_tracks_dropped(monkeypatch):
    monkeypatch.setattr(transcode.streaming, "video_encoder", lambda: ("libx264", ()))
    info = make_info(
        subtitle_tracks=[
            streaming.SubtitleTrack(
                index=3, codec="subrip", language="eng", title="English", default=True
            ),
            streaming.SubtitleTrack(index=4, codec="hdmv_pgs_subtitle", language="eng"),
            streaming.SubtitleTrack(
                index=5, codec="ass", language="jpn", title="Signs", forced=True
            ),
        ]
    )
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mkv")
    assert [track.stream_index for track in plan.subtitle_tracks] == [3, 5]

    cmd = transcode._build_command("in.mkv", "out.mp4", plan, info)
    maps = flag_values(cmd, "-map")
    assert "0:3" in maps and "0:5" in maps
    assert "0:4" not in maps, "bitmap subtitles must not be mapped into the MP4"
    assert cmd[cmd.index("-c:s") + 1] == "mov_text"
    assert cmd[cmd.index("-metadata:s:s:0") + 1] == "language=eng"
    assert cmd[cmd.index("-metadata:s:s:1") + 1] == "language=jpn"
    assert cmd[cmd.index("-disposition:s:0") + 1] == "default"
    assert cmd[cmd.index("-disposition:s:1") + 1] == "forced"


def test_subtitle_reports_include_sidecars_and_bitmap_tracks():
    info = make_info(
        subtitle_tracks=[
            streaming.SubtitleTrack(
                index=3, codec="subrip", language="eng", default=True, forced=True
            ),
            streaming.SubtitleTrack(index=4, codec="hdmv_pgs_subtitle", language="eng"),
        ]
    )
    plan = transcode.plan_conversion(info, "mp4-native", "movie.mkv")
    reports = transcode._subtitle_reports(info, plan, {3: "/tmp/movie.track3.eng.vtt"})

    assert [report.index for report in reports] == [0, 1]
    assert reports[0].stream_index == 3
    assert reports[0].sidecar_path == "/tmp/movie.track3.eng.vtt"
    assert reports[0].bitmap is False
    assert reports[0].default is True and reports[0].forced is True
    assert reports[1].stream_index == 4
    assert reports[1].bitmap is True
    assert reports[1].sidecar_path is None


def test_extract_text_subtitles_writes_sidecars_and_skips_bitmap(tmp_path, monkeypatch):
    info = make_info(
        subtitle_tracks=[
            streaming.SubtitleTrack(index=3, codec="subrip", language="eng"),
            streaming.SubtitleTrack(index=4, codec="hdmv_pgs_subtitle", language="eng"),
            streaming.SubtitleTrack(index=5, codec="ass", language="jpn"),
        ]
    )

    def fake_run(cmd, **kwargs):
        Path(cmd[-1]).write_text(
            "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n",
            encoding="utf-8",
        )
        return SimpleNamespace(returncode=0, stderr="")

    monkeypatch.setattr(transcode.subprocess, "run", fake_run)
    paths = transcode._extract_text_subtitles(
        "movie.mkv", info, str(tmp_path), "movie"
    )

    assert set(paths) == {3, 5}
    assert Path(paths[3]).name == "movie.track3.eng.vtt"
    assert Path(paths[5]).name == "movie.track5.jpn.vtt"
    assert Path(paths[3]).read_text(encoding="utf-8").startswith("WEBVTT")
    assert not any("track4" in name for name in os.listdir(tmp_path))


def test_skip_still_extracts_text_subtitles(tmp_path, monkeypatch):
    source = tmp_path / "movie.mp4"
    source.write_bytes(b"already compatible")
    info = make_info(
        subtitle_tracks=[
            streaming.SubtitleTrack(index=2, codec="mov_text", language="eng")
        ]
    )
    monkeypatch.setattr(transcode.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(transcode.streaming, "probe_source", lambda path: info)
    sidecar = tmp_path / "movie.track2.eng.vtt"
    monkeypatch.setattr(
        transcode,
        "_extract_text_subtitles",
        lambda *args, **kwargs: {2: str(sidecar)},
    )

    output = transcode.convert_file(str(source), "mp4-1080")

    assert output.path == str(source)
    assert output.basename == "movie.mp4"
    assert [track.index for track in output.audio_tracks] == [0]
    assert output.subtitle_tracks[0].sidecar_path == str(sidecar)


def test_convert_file_retries_without_subtitles_when_muxing_fails(tmp_path, monkeypatch):
    source = tmp_path / "movie.mkv"
    source.write_bytes(b"x" * 1000)
    info = make_info(
        subtitle_tracks=[
            streaming.SubtitleTrack(index=3, codec="ass", language="eng")
        ]
    )
    monkeypatch.setattr(transcode.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(transcode.streaming, "probe_source", lambda path: info)

    calls = []

    def fake_ffmpeg(cmd, duration, on_progress, should_cancel, log_path):
        calls.append(cmd)
        if len(calls) == 1:
            raise transcode.TranscodeError("subtitle mux failed")
        Path(cmd[-1]).write_bytes(b"converted")

    monkeypatch.setattr(transcode, "_run_ffmpeg", fake_ffmpeg)
    monkeypatch.setattr(
        transcode,
        "_extract_text_subtitles",
        lambda *args, **kwargs: {},
    )

    output = transcode.convert_file(str(source), "mp4-native")

    assert len(calls) == 2
    assert "-map" in calls[0] and "0:3" in calls[0]
    assert "0:3" not in calls[1], "retry must not map the failing subtitle stream"
    assert output.basename == "movie.mp4"
    assert Path(output.path).exists()


def test_convert_file_returns_audio_and_subtitle_metadata(tmp_path, monkeypatch):
    source = tmp_path / "movie.mkv"
    source.write_bytes(b"x" * 1000)
    info = make_info(
        audio_tracks=[
            streaming.AudioTrack(
                index=1, codec="aac", channels=2, language="eng", title="English", default=True
            ),
            streaming.AudioTrack(index=2, codec="ac3", channels=6, language="jpn"),
        ],
        subtitle_tracks=[
            streaming.SubtitleTrack(
                index=3, codec="subrip", language="eng", default=True, forced=True
            )
        ],
    )
    monkeypatch.setattr(transcode.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(transcode.streaming, "probe_source", lambda path: info)

    def fake_ffmpeg(cmd, duration, on_progress, should_cancel, log_path):
        Path(cmd[-1]).write_bytes(b"converted")
        if on_progress:
            on_progress(100.0, None)

    def fake_extract(source_path, probe, output_dir, stem):
        path = Path(output_dir) / f"{stem}.track3.eng.vtt"
        path.write_text("WEBVTT\n", encoding="utf-8")
        return {3: str(path)}

    monkeypatch.setattr(transcode, "_run_ffmpeg", fake_ffmpeg)
    monkeypatch.setattr(transcode, "_extract_text_subtitles", fake_extract)

    output = transcode.convert_file(str(source), "mp4-native")

    assert output.basename == "movie.mp4"
    assert output.path == str(tmp_path / "movie.mp4")
    assert not source.exists()
    assert Path(output.path).read_bytes() == b"converted"
    assert [(track.index, track.codec, track.channels) for track in output.audio_tracks] == [
        (0, "aac", 2),
        (1, "aac", 2),
    ]
    assert output.audio_tracks[1].language == "jpn"
    assert output.subtitle_tracks[0].stream_index == 3
    assert output.subtitle_tracks[0].sidecar_path == str(tmp_path / "movie.track3.eng.vtt")
    assert output.subtitle_tracks[0].forced is True
