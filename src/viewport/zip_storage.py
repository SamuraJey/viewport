import re
from collections.abc import AsyncIterator
from contextlib import AbstractAsyncContextManager, AsyncExitStack, asynccontextmanager
from typing import NotRequired, Protocol, TypedDict, Unpack, cast

import aioboto3
import anyio
from aiobotocore.config import AioConfig
from aiohttp import ClientPayloadError
from botocore.exceptions import IncompleteReadError, ReadTimeoutError, ResponseStreamingError
from fastapi import FastAPI
from starlette.types import Scope

from viewport.s3_utils import get_s3_settings
from viewport.services.zip_admission import MAX_ACTIVE_ZIPS
from viewport.zip_metrics import ZIP_S3_GET, ZIP_S3_READ

_READ_SIZE = 1024 * 1024
_RESUME_ATTEMPTS = 2
_GET_TIMEOUT = 20
_READ_TIMEOUT = 10
_CLOSE_TIMEOUT = 5
_TRANSIENT_READ_ERRORS = (TimeoutError, ReadTimeoutError, ResponseStreamingError, IncompleteReadError, ClientPayloadError)
_CONTENT_RANGE = re.compile(r"bytes (\d+)-(\d+)/(\d+)")


class _Body(Protocol):
    async def read(self, amt: int) -> bytes: ...

    def close(self) -> None: ...


class _GetArgs(TypedDict):
    Bucket: str
    Key: str
    Range: NotRequired[str]
    IfMatch: NotRequired[str]
    VersionId: NotRequired[str]


class _ObjectResponse(TypedDict):
    Body: _Body
    ContentLength: NotRequired[int]
    ContentRange: NotRequired[str]
    ETag: NotRequired[str]
    VersionId: NotRequired[str]
    ResponseMetadata: NotRequired[dict[str, int]]


class ZipS3Client(Protocol):
    async def get_object(self, **kwargs: Unpack[_GetArgs]) -> _ObjectResponse: ...


class ZipStorageError(RuntimeError):
    pass


def _new_client() -> AbstractAsyncContextManager[ZipS3Client]:
    settings = get_s3_settings()
    endpoint = settings.endpoint
    if not endpoint.startswith(("http://", "https://")):
        endpoint = f"{'https' if settings.use_ssl else 'http'}://{endpoint}"
    return cast(
        AbstractAsyncContextManager[ZipS3Client],
        aioboto3.Session().client(
            "s3",
            endpoint_url=endpoint,
            region_name=settings.region,
            aws_access_key_id=settings.access_key,
            aws_secret_access_key=settings.secret_key,
            config=AioConfig(
                signature_version=settings.signature_version,
                # One current object and at most one prefetched object per ZIP.
                max_pool_connections=MAX_ACTIVE_ZIPS * 2,
                retries={"total_max_attempts": 2, "mode": "standard"},
                connect_timeout=5,
                read_timeout=10,
                s3={"addressing_style": "path"},
            ),
        ),
    )


class _ZipStorage:
    def __init__(self, stack: AsyncExitStack) -> None:
        self._stack = stack
        self._lock = anyio.Lock()
        self._client: ZipS3Client | None = None

    async def get_client(self) -> ZipS3Client:
        if self._client is None:
            async with self._lock:
                if self._client is None:
                    self._client = await self._stack.enter_async_context(_new_client())
        return self._client


@asynccontextmanager
async def zip_s3_lifespan(app: FastAPI) -> AsyncIterator[None]:
    stack = AsyncExitStack()
    app.state.zip_storage = _ZipStorage(stack)
    try:
        yield
    finally:
        del app.state.zip_storage
        with anyio.fail_after(_CLOSE_TIMEOUT, shield=True):
            await stack.aclose()


async def get_zip_s3_client(scope: Scope) -> ZipS3Client:
    storage: _ZipStorage = scope["app"].state.zip_storage
    return await storage.get_client()


async def _get_object(client: ZipS3Client, args: _GetArgs) -> _ObjectResponse:
    with ZIP_S3_GET.time(), anyio.fail_after(_GET_TIMEOUT):
        return await client.get_object(**args)


async def _read_chunk(body: _Body) -> bytes:
    # The SDK returns available bytes, not necessarily the requested count.
    # Keep chunk size and one deadline across all reads, even with continuous input.
    with anyio.fail_after(_READ_TIMEOUT):
        first = await body.read(_READ_SIZE)
        if not first or len(first) >= _READ_SIZE:
            return first
        following = await body.read(_READ_SIZE - len(first))
        if not following:
            return first
        buffer = bytearray(first)
        buffer.extend(following)
        while len(buffer) < _READ_SIZE:
            chunk = await body.read(_READ_SIZE - len(buffer))
            if not chunk:
                break
            buffer.extend(chunk)
        return bytes(buffer)


class ZipObject:
    def __init__(self, client: ZipS3Client, bucket: str, key: str, response: _ObjectResponse) -> None:
        self.client = client
        self.bucket = bucket
        self.key = key
        self.body: _Body | None = response["Body"]
        self.size = response.get("ContentLength")
        self.etag = response.get("ETag")
        self.version = response.get("VersionId")
        self.offset = 0
        self.resume_attempts = 0

    @classmethod
    async def open(cls, client: ZipS3Client, bucket: str, key: str) -> "ZipObject":
        return cls(client, bucket, key, await _get_object(client, {"Bucket": bucket, "Key": key}))

    def close(self) -> None:
        if self.body is not None:
            body, self.body = self.body, None
            body.close()

    async def _resume(self) -> None:
        assert self.etag and self.size is not None
        self.resume_attempts += 1
        args: _GetArgs = {"Bucket": self.bucket, "Key": self.key, "Range": f"bytes={self.offset}-", "IfMatch": self.etag}
        if self.version is not None:
            args["VersionId"] = self.version
        response = await _get_object(self.client, args)
        self.body = response["Body"]
        match = _CONTENT_RANGE.fullmatch(response.get("ContentRange", ""))
        if (
            response.get("ResponseMetadata", {}).get("HTTPStatusCode") != 206
            or response.get("ETag") != self.etag
            or (self.version is not None and response.get("VersionId") != self.version)
            or match is None
            or tuple(map(int, match.groups())) != (self.offset, self.size - 1, self.size)
            or response.get("ContentLength") != self.size - self.offset
        ):
            self.close()
            raise ZipStorageError("S3 did not return the requested ZIP object range and version")

    async def read(self) -> bytes:
        while True:
            assert self.body is not None
            try:
                with ZIP_S3_READ.time():
                    chunk = await _read_chunk(self.body)
                if self.size is not None:
                    if self.offset + len(chunk) > self.size:
                        raise ZipStorageError("S3 returned more ZIP object bytes than advertised")
                    if len(chunk) < _READ_SIZE and self.offset + len(chunk) < self.size:
                        raise IncompleteReadError(actual_bytes=self.offset + len(chunk), expected_bytes=self.size)
            except _TRANSIENT_READ_ERRORS:
                self.close()  # Awaited SDK read has already unwound.
                if not self.etag or self.size is None or self.offset >= self.size or self.resume_attempts >= _RESUME_ATTEMPTS:
                    raise
                await self._resume()
            else:
                self.offset += len(chunk)
                if not chunk:
                    self.close()
                return chunk
