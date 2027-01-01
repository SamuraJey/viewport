from collections.abc import Callable, Iterator
from contextlib import contextmanager
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from viewport import zip_stream


class ZipBody(BytesIO):
    async def read(self, size: int = -1) -> bytes:
        return super().read(size)


@contextmanager
def mock_zip_s3(payload: bytes | Callable[[str], bytes] = b"zip-content", *, body: ZipBody | None = None, bucket: str = "test-bucket") -> Iterator[AsyncMock]:
    """Patch ZIP's I/O seam without starting the application lifespan or object store."""

    def object_response(Bucket: str, Key: str) -> dict[str, ZipBody | int]:
        assert Bucket == bucket
        if body is not None:
            return {"Body": body}
        content = payload(Key) if callable(payload) else payload
        return {"Body": ZipBody(content), "ContentLength": len(content)}

    get_object = AsyncMock(side_effect=object_response)
    with (
        patch.object(zip_stream, "get_s3_settings", return_value=SimpleNamespace(bucket=bucket)),
        patch.object(zip_stream, "get_zip_s3_client", new=AsyncMock(return_value=SimpleNamespace(get_object=get_object))),
    ):
        yield get_object
