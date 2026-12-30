import asyncio
import re
from collections.abc import AsyncIterator, Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from functools import partial
from typing import NotRequired, Protocol, TypedDict, Unpack, cast

import anyio
import boto3
from botocore.config import Config
from botocore.exceptions import IncompleteReadError, ReadTimeoutError, ResponseStreamingError
from fastapi import FastAPI
from starlette.types import Scope

from viewport.s3_utils import get_s3_settings
from viewport.services.zip_admission import MAX_ACTIVE_ZIPS
from viewport.zip_metrics import ZIP_S3_GET, ZIP_S3_READ

# One current object and at most one prefetched object per admitted ZIP.
_READ_SIZE = 1024 * 1024
_RESUME_ATTEMPTS = 2
_GET_TIMEOUT = 20
_TRANSIENT_READ_ERRORS = (ReadTimeoutError, ResponseStreamingError, IncompleteReadError)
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


class _Workers:
    def __init__(self) -> None:
        parallelism = MAX_ACTIVE_ZIPS * 2
        self.executor = ThreadPoolExecutor(max_workers=parallelism, thread_name_prefix="viewport-zip-s3")
        self.slots = asyncio.Semaphore(parallelism)

    async def submit[T](self, call: Callable[[], T]) -> asyncio.Future[T]:
        await self.slots.acquire()
        try:
            future = asyncio.get_running_loop().run_in_executor(self.executor, call)
        except BaseException:
            self.slots.release()
            raise
        # A disconnected ASGI task does not return the slot while its worker
        # still owns a socket. The semaphore also bounds the executor queue.
        future.add_done_callback(self._release)
        return future

    def _release[T](self, future: asyncio.Future[T]) -> None:
        self.slots.release()
        if not future.cancelled():
            future.exception()


class _SyncBody(Protocol):
    def read(self, amt: int) -> bytes: ...

    def close(self) -> None: ...


class _SyncResponse(TypedDict):
    Body: _SyncBody
    ContentLength: NotRequired[int]
    ContentRange: NotRequired[str]
    ETag: NotRequired[str]
    VersionId: NotRequired[str]
    ResponseMetadata: NotRequired[dict[str, int]]


class _SyncClient(Protocol):
    def get_object(self, **kwargs: Unpack[_GetArgs]) -> _SyncResponse: ...

    def close(self) -> None: ...


class _WorkerBody:
    def __init__(self, body: _SyncBody, workers: _Workers) -> None:
        self.body = body
        self.workers = workers
        self.pending: asyncio.Future[bytes] | None = None

    async def read(self, amt: int) -> bytes:
        self.pending = await self.workers.submit(partial(self.body.read, amt))
        return await asyncio.shield(self.pending)

    def close(self) -> None:
        if self.pending is None or self.pending.done():
            self.body.close()
        else:
            # Don't close a urllib3 response concurrently with its read. That
            # worker owns it until the read returns or hits the socket timeout.
            self.pending.add_done_callback(self._close_after_read)

    def _close_after_read(self, _future: asyncio.Future[bytes]) -> None:
        self.body.close()


def _close_abandoned_get(future: asyncio.Future[_SyncResponse]) -> None:
    if not future.cancelled() and future.exception() is None:
        future.result()["Body"].close()


def _close_abandoned_client(future: asyncio.Future[_SyncClient]) -> None:
    if not future.cancelled() and future.exception() is None:
        future.result().close()


def _new_client() -> _SyncClient:
    settings = get_s3_settings()
    endpoint = settings.endpoint
    if not endpoint.startswith(("http://", "https://")):
        endpoint = f"{'https' if settings.use_ssl else 'http'}://{endpoint}"
    return cast(
        _SyncClient,
        boto3.client(
            "s3",
            endpoint_url=endpoint,
            region_name=settings.region,
            aws_access_key_id=settings.access_key,
            aws_secret_access_key=settings.secret_key,
            config=Config(
                signature_version=settings.signature_version,
                max_pool_connections=MAX_ACTIVE_ZIPS * 2,
                retries={"total_max_attempts": 2, "mode": "standard"},
                connect_timeout=5,
                read_timeout=10,
                s3={"addressing_style": "path"},
            ),
        ),
    )


class _ZipStorage:
    def __init__(self) -> None:
        self.workers = _Workers()
        self.lock = anyio.Lock()
        self.client: _SyncClient | None = None

    async def _get_client(self) -> _SyncClient:
        if self.client is None:
            async with self.lock:
                if self.client is None:
                    future = await self.workers.submit(_new_client)
                    try:
                        self.client = await asyncio.shield(future)
                    except asyncio.CancelledError:
                        future.add_done_callback(_close_abandoned_client)
                        raise
        return self.client

    async def get_object(self, **kwargs: Unpack[_GetArgs]) -> _ObjectResponse:
        client = await self._get_client()
        future = await self.workers.submit(partial(client.get_object, **kwargs))
        try:
            result = await asyncio.shield(future)
        except asyncio.CancelledError:
            future.add_done_callback(_close_abandoned_get)
            raise
        body = _WorkerBody(result["Body"], self.workers)
        return {**result, "Body": body}

    async def close(self) -> None:
        await anyio.to_thread.run_sync(self.workers.executor.shutdown)
        if self.client is not None:
            self.client.close()


@asynccontextmanager
async def zip_s3_lifespan(app: FastAPI) -> AsyncIterator[None]:
    storage = _ZipStorage()
    app.state.zip_storage = storage
    try:
        yield
    finally:
        try:
            with anyio.CancelScope(shield=True):
                await storage.close()
        finally:
            del app.state.zip_storage


async def get_zip_s3_client(scope: Scope) -> ZipS3Client:
    return cast(ZipS3Client, scope["app"].state.zip_storage)


async def _get_object(client: ZipS3Client, args: _GetArgs) -> _ObjectResponse:
    with ZIP_S3_GET.time(), anyio.fail_after(_GET_TIMEOUT):
        return await client.get_object(**args)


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
        self.close()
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
                    chunk = await self.body.read(_READ_SIZE)
                if self.size is not None:
                    if self.offset + len(chunk) > self.size:
                        raise ZipStorageError("S3 returned more ZIP object bytes than advertised")
                    if not chunk and self.offset < self.size:
                        raise IncompleteReadError(actual_bytes=self.offset, expected_bytes=self.size)
            except _TRANSIENT_READ_ERRORS:
                if not self.etag or self.size is None or self.offset >= self.size or self.resume_attempts >= _RESUME_ATTEMPTS:
                    raise
                await self._resume()
            else:
                self.offset += len(chunk)
                if not chunk:
                    self.close()
                return chunk
