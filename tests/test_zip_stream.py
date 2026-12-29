import io
import zipfile
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from viewport import zip_stream
from viewport.downloads import DownloadEntry
from viewport.zip_stream import stream_zip


@pytest.fixture
def mock_s3_client(monkeypatch):
    client = MagicMock()
    monkeypatch.setattr(zip_stream, "get_s3_settings", lambda: SimpleNamespace(bucket="bucket"))
    monkeypatch.setattr(zip_stream, "get_s3_client", lambda: client)
    return client


def test_stream_zip_reads_and_closes_each_object_in_archive_order(mock_s3_client):
    entries = [DownloadEntry("z-key", "z.jpg", "image"), DownloadEntry("a-key", "a.mp4", "video")]
    first_payload = b"a" * (1024 * 1024 + 1)
    second_payload = b"second video"
    first_body = io.BytesIO(first_payload)
    second_body = io.BytesIO(second_payload)
    streams = {"z-key": MagicMock(wraps=first_body), "a-key": MagicMock(wraps=second_body)}
    requests = []

    def get_object(*, Bucket, Key):
        if Key == "a-key":
            assert first_body.closed
        requests.append((Bucket, Key))
        return {"Body": streams[Key]}

    mock_s3_client.get_object.side_effect = get_object
    stream = stream_zip(entries)
    mock_s3_client.get_object.assert_not_called()

    with zipfile.ZipFile(io.BytesIO(b"".join(stream))) as archive:
        assert archive.namelist() == ["z.jpg", "a.mp4"]
        assert archive.read("z.jpg") == first_payload
        assert archive.read("a.mp4") == second_payload

    assert requests == [("bucket", "z-key"), ("bucket", "a-key")]
    for chunks in streams.values():
        assert chunks.read.call_args_list
        assert all(call.args == (1024 * 1024,) and not call.kwargs for call in chunks.read.call_args_list)
        chunks.close.assert_called_once_with()
    assert second_body.closed


def test_stream_zip_propagates_read_errors_and_closes_body(mock_s3_client):
    body = MagicMock()
    error = OSError("S3 body read failed")
    body.read.side_effect = error
    mock_s3_client.get_object.return_value = {"Body": body}

    with pytest.raises(OSError) as raised:
        b"".join(stream_zip([DownloadEntry("key", "file.jpg", "image")]))

    assert raised.value is error
    body.close.assert_called_once_with()


def test_stream_zip_closes_active_body_when_iteration_stops_early(mock_s3_client):
    body = io.BytesIO(b"first chunk")
    active_stream = MagicMock(wraps=body)
    mock_s3_client.get_object.return_value = {"Body": active_stream}
    entries = [DownloadEntry("first-key", "first.jpg", "image"), DownloadEntry("second-key", "second.jpg", "image")]

    with closing(iter(stream_zip(entries))) as chunks:
        for _ in chunks:
            if active_stream.read.called:
                break
        active_stream.read.assert_called_once_with(1024 * 1024)
        assert not body.closed

    mock_s3_client.get_object.assert_called_once_with(Bucket="bucket", Key="first-key")
    active_stream.close.assert_called_once_with()
    assert body.closed


def test_stream_zip_resolves_settings_before_iteration(monkeypatch):
    get_settings = MagicMock(side_effect=ValueError("invalid S3 settings"))
    monkeypatch.setattr(zip_stream, "get_s3_settings", get_settings)

    with pytest.raises(ValueError, match="invalid S3 settings"):
        stream_zip([DownloadEntry("key", "file.jpg", "image")])
