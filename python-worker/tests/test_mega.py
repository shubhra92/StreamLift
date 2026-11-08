"""MEGA upload helpers used by subtitle sidecars."""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from streamlift_worker import mega  # noqa: E402


class _FakeFolder:
    def __init__(self, node_id, directory=True):
        self.node_id = node_id
        self.directory = directory


class _FakeClient:
    def __init__(self, folder):
        self.folder = folder
        self.names = []

    def create_folder(self, name):
        self.names.append(name)
        if isinstance(self.folder, Exception):
            raise self.folder
        return self.folder


def test_ensure_folder_returns_directory_node(monkeypatch):
    client = _FakeClient(_FakeFolder("FOLDER1"))
    monkeypatch.setattr(mega, "get_mega_client", lambda config: client)

    assert mega.ensure_folder(object(), "movie.subtitle") == "FOLDER1"
    assert client.names == ["movie.subtitle"]


def test_ensure_folder_rejects_file_collision(monkeypatch):
    client = _FakeClient(_FakeFolder("FILE1", directory=False))
    monkeypatch.setattr(mega, "get_mega_client", lambda config: client)

    assert mega.ensure_folder(object(), "movie.subtitle") is None


def test_ensure_folder_returns_none_on_error(monkeypatch):
    client = _FakeClient(RuntimeError("boom"))
    monkeypatch.setattr(mega, "get_mega_client", lambda config: client)

    assert mega.ensure_folder(object(), "movie.subtitle") is None


def test_upload_file_to_mega_passes_dest(monkeypatch, tmp_path):
    source = tmp_path / "sidecar.vtt"
    source.write_text("WEBVTT\n", encoding="utf-8")

    captured = {}

    def fake_stream(config, stream, file_size, file_name, **kwargs):
        captured["dest"] = kwargs.get("dest")
        captured["name"] = file_name
        captured["size"] = file_size
        return "NODE1"

    monkeypatch.setattr(mega, "stream_to_mega", fake_stream)

    handle = mega.upload_file_to_mega(
        object(), str(source), "sidecar.vtt", dest="FOLDER1"
    )

    assert handle == "NODE1"
    assert captured == {
        "dest": "FOLDER1",
        "name": "sidecar.vtt",
        "size": len(b"WEBVTT\n"),
    }
    assert not source.exists()  # deleted after a successful upload
