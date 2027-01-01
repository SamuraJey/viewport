import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

import pytest
from aiohttp import web
from fastapi import FastAPI

from viewport import zip_storage
from viewport.s3_utils import S3Settings
from viewport.zip_storage import ZipObject, get_zip_s3_client, zip_s3_lifespan


@asynccontextmanager
async def _endpoint(handler: Callable[[web.Request], Awaitable[web.StreamResponse]], monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[None]:
    app = web.Application()
    app.router.add_get("/bucket/{key}", handler)
    runner = web.AppRunner(app)
    await runner.setup()
    try:
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        host, port = runner.addresses[0]
        settings = S3Settings(endpoint=f"http://{host}:{port}", access_key="local", secret_key="local", region="us-east-1")
        monkeypatch.setattr(zip_storage, "get_s3_settings", lambda: settings)
        yield
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_trickling_read_deadline_resumes_from_last_delivered_byte(monkeypatch: pytest.MonkeyPatch) -> None:
    prefix, suffix = b"a" * 1024, b"b" * 128
    size = len(prefix) + len(suffix)
    first_byte_sent = asyncio.Event()
    release = asyncio.Event()
    saw_range: list[tuple[str | None, str | None, str | None]] = []

    async def serve(request: web.Request) -> web.StreamResponse:
        headers = {"ETag": '"same"', "x-amz-version-id": "v1"}
        if request.headers.get("Range") is not None:
            saw_range.append((request.headers.get("Range"), request.headers.get("If-Match"), request.query.get("versionId")))
            headers["Content-Range"] = f"bytes {len(prefix)}-{size - 1}/{size}"
            release.set()
            return web.Response(status=206, headers=headers, body=suffix)
        headers["Content-Length"] = str(size)
        response = web.StreamResponse(headers=headers)
        await response.prepare(request)
        await response.write(prefix)
        try:
            for byte in suffix:
                if release.is_set():
                    break
                await response.write(bytes((byte,)))
                first_byte_sent.set()
                await asyncio.sleep(0.01)
        except ConnectionResetError:
            pass
        return response

    app = FastAPI()
    monkeypatch.setattr(zip_storage, "_READ_SIZE", len(prefix))
    monkeypatch.setattr(zip_storage, "_READ_TIMEOUT", 0.12)
    async with _endpoint(serve, monkeypatch):
        try:
            async with zip_s3_lifespan(app):
                client = await get_zip_s3_client({"app": app})
                obj = await ZipObject.open(client, "bucket", "slow")
                try:
                    assert await obj.read() == prefix
                    await asyncio.wait_for(first_byte_sent.wait(), timeout=1)
                    async with asyncio.timeout(1):
                        assert await obj.read() == suffix
                        assert await obj.read() == b""
                finally:
                    obj.close()
        finally:
            release.set()
    assert saw_range == [(f"bytes={len(prefix)}-", '"same"', "v1")]


@pytest.mark.asyncio
async def test_cancelled_pending_read_returns_pool_slot_and_allows_lifespan_shutdown(monkeypatch: pytest.MonkeyPatch) -> None:
    reading = asyncio.Event()
    disconnected = asyncio.Event()
    release = asyncio.Event()

    async def serve(request: web.Request) -> web.StreamResponse:
        key = request.match_info["key"]
        if key == "next":
            return web.Response(body=b"next")
        response = web.StreamResponse(headers={"Content-Length": "1024"})
        await response.prepare(request)
        try:
            while not release.is_set():
                await response.write(b"x")
                await asyncio.sleep(0.02)
        except ConnectionResetError:
            if key == "pending":
                disconnected.set()
        return response

    # Exercise pool reuse at the real configured connection limit, not with a fake client.
    monkeypatch.setattr(zip_storage, "MAX_ACTIVE_ZIPS", 1)
    app = FastAPI()
    async with _endpoint(serve, monkeypatch):
        try:
            async with asyncio.timeout(3), zip_s3_lifespan(app):
                client = await get_zip_s3_client({"app": app})
                # One held response plus one blocked reader occupies both connections.
                held = await ZipObject.open(client, "bucket", "held")
                pending = await ZipObject.open(client, "bucket", "pending")

                async def read_until_disconnect() -> None:
                    reading.set()
                    try:
                        await pending.read()
                    finally:
                        pending.close()

                task = asyncio.create_task(read_until_disconnect())
                try:
                    await reading.wait()
                    await asyncio.sleep(0)
                    assert not task.done()
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                    async with asyncio.timeout(1):
                        await disconnected.wait()
                        next_object = await ZipObject.open(client, "bucket", "next")
                        try:
                            assert await next_object.read() == b"next"
                        finally:
                            next_object.close()
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    pending.close()
                    held.close()
        finally:
            release.set()
    assert not hasattr(app.state, "zip_storage")
