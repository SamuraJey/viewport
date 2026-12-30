import asyncio
from collections.abc import Callable
from threading import Event
from typing import Literal
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI

from viewport.zip_storage import get_zip_s3_client, zip_s3_lifespan


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["get", "read"])
async def test_cancelled_storage_operation_closes_body_after_worker_releases_it(monkeypatch: pytest.MonkeyPatch, operation: Literal["get", "read"]) -> None:
    app = FastAPI()
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    closed = asyncio.Event()
    release = Event()
    finished = Event()
    body = MagicMock()
    client = MagicMock()

    def block[T](result: T) -> Callable[..., T]:
        def call(*_args: object, **_kwargs: object) -> T:
            loop.call_soon_threadsafe(started.set)
            if not release.wait(3):
                raise AssertionError("test did not release the blocked S3 worker")
            finished.set()
            return result

        return call

    def close() -> None:
        assert finished.is_set(), "body closed concurrently with its owner"
        loop.call_soon_threadsafe(closed.set)

    body.close.side_effect = close
    response = {"Body": body}
    if operation == "get":
        client.get_object.side_effect = block(response)
    else:
        client.get_object.return_value = response
        body.read.side_effect = block(b"data")
    monkeypatch.setattr("viewport.zip_storage.boto3.client", lambda *_args, **_kwargs: client)

    async with zip_s3_lifespan(app):
        s3 = await get_zip_s3_client({"app": app})

        async def request() -> None:
            result = await s3.get_object(Bucket="bucket", Key="file")
            try:
                await result["Body"].read(1024)
            finally:
                result["Body"].close()

        task = asyncio.create_task(request())
        try:
            async with asyncio.timeout(2):
                await started.wait()
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                body.close.assert_not_called()
                release.set()
                await closed.wait()
        finally:
            release.set()
            await asyncio.gather(task, return_exceptions=True)
    body.close.assert_called_once_with()
    client.close.assert_called_once_with()
