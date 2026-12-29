from collections.abc import Generator, Iterable, Sequence
from contextlib import closing
from typing import TYPE_CHECKING

import zipstream

from viewport.s3_utils import get_s3_client, get_s3_settings

if TYPE_CHECKING:
    from viewport.downloads import DownloadEntry


def _read_object(bucket: str, key: str) -> Generator[bytes]:
    body = get_s3_client().get_object(Bucket=bucket, Key=key)["Body"]
    try:
        yield from iter(lambda: body.read(1024 * 1024), b"")
    finally:
        body.close()


def _stream_zip(entries: Sequence[DownloadEntry], bucket: str) -> Generator[bytes]:
    archive = zipstream.ZipStream()
    for entry in entries:
        # ZipStream iterates the source but does not close it on interruption.
        with closing(_read_object(bucket, entry.object_key)) as chunks:
            archive.add(chunks, arcname=entry.filename)
            yield from archive.file()

    yield from archive.footer()


def stream_zip(entries: Sequence[DownloadEntry]) -> Iterable[bytes]:
    """Yield a ZIP in entry order without fetching objects ahead of their data."""
    return _stream_zip(entries, get_s3_settings().bucket)
