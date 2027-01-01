import importlib
import sys
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI

from viewport.zip_storage import get_zip_s3_client


@pytest.fixture
def main_module():
    with (
        patch("viewport.logging_config.configure_logging"),
        patch("viewport.metrics.setup_metrics"),
        patch("viewport.models.db.get_engine", return_value=MagicMock(name="engine")),
        patch("viewport.admin.ViewportAdmin"),
    ):
        import viewport.main as imported_main

        try:
            yield importlib.reload(imported_main)
        finally:
            # Do not reload outside the patches: a real ``get_engine()`` call would
            # make this import-only lifespan test depend on ambient DB settings.
            sys.modules.pop("viewport.main", None)


def test_import_main_does_not_initialize_admin_db_sessionmaker():
    with (
        patch("viewport.logging_config.configure_logging"),
        patch("viewport.metrics.setup_metrics"),
        patch("viewport.models.db.get_engine", return_value=MagicMock(name="engine")),
        patch(
            "viewport.admin.auth.get_session_maker",
            side_effect=AssertionError("sessionmaker should be lazy"),
        ) as mock_get_session_maker,
        patch("viewport.admin.ViewportAdmin"),
    ):
        try:
            import viewport.main as imported_main

            reloaded_main = importlib.reload(imported_main)
        finally:
            sys.modules.pop("viewport.main", None)

    mock_get_session_maker.assert_not_called()
    assert reloaded_main.authentication_backend._session_maker is None


@pytest.mark.asyncio
async def test_lifespan_reraises_startup_error(main_module):
    startup_error = RuntimeError("s3 init failed")

    with patch.object(main_module, "AsyncS3Client", side_effect=startup_error), patch.object(main_module, "logger") as mock_logger, pytest.raises(RuntimeError, match="s3 init failed"):
        async with main_module.lifespan(FastAPI()):
            pass

    mock_logger.error.assert_called_once_with("Failed to initialize S3 client: %s", startup_error)


@pytest.mark.asyncio
async def test_lifespan_logs_s3_shutdown_error(main_module):
    s3_close_error = RuntimeError("s3 close failed")
    mock_s3_client = MagicMock()
    mock_s3_client.close = AsyncMock(side_effect=s3_close_error)
    mock_s3_client.configure_bucket_cors = AsyncMock()

    mock_redis_service = MagicMock()
    mock_redis_service.is_available = True
    mock_redis_service.close = AsyncMock()

    with (
        patch.object(main_module, "AsyncS3Client", return_value=mock_s3_client),
        patch.object(main_module, "get_s3_client_instance", return_value=mock_s3_client),
        patch.object(main_module.RedisService, "create", new=AsyncMock(return_value=mock_redis_service)),
        patch.object(main_module, "set_s3_client_instance"),
        patch.object(main_module, "set_redis_service"),
        patch.object(main_module, "set_presigned_cache_service"),
        patch.object(main_module, "logger") as mock_logger,
    ):
        async with main_module.lifespan(FastAPI()):
            pass

    mock_logger.error.assert_any_call("Error during S3 client shutdown: %s", s3_close_error)


@pytest.mark.asyncio
async def test_lifespan_logs_redis_shutdown_error(main_module):
    redis_close_error = RuntimeError("redis close failed")
    mock_s3_client = MagicMock()
    mock_s3_client.close = AsyncMock()
    mock_s3_client.configure_bucket_cors = AsyncMock()

    mock_redis_service = MagicMock()
    mock_redis_service.is_available = True
    mock_redis_service.close = AsyncMock(side_effect=redis_close_error)

    with (
        patch.object(main_module, "AsyncS3Client", return_value=mock_s3_client),
        patch.object(main_module, "get_s3_client_instance", return_value=mock_s3_client),
        patch.object(main_module.RedisService, "create", new=AsyncMock(return_value=mock_redis_service)),
        patch.object(main_module, "set_s3_client_instance"),
        patch.object(main_module, "set_redis_service"),
        patch.object(main_module, "set_presigned_cache_service"),
        patch.object(main_module, "logger") as mock_logger,
    ):
        async with main_module.lifespan(FastAPI()):
            pass

    mock_logger.error.assert_any_call("Error during Redis service shutdown: %s", redis_close_error)


@pytest.mark.asyncio
async def test_lifespan_reuses_and_closes_dedicated_zip_s3_client(main_module: object) -> None:
    app = FastAPI()
    normal_s3 = MagicMock(configure_bucket_cors=AsyncMock(), close=AsyncMock())
    redis = MagicMock(is_available=True, close=AsyncMock())
    body = MagicMock()
    dedicated_client = MagicMock(get_object=AsyncMock(return_value={"Body": body}))
    closed = AsyncMock()

    @asynccontextmanager
    async def client_context():
        try:
            yield dedicated_client
        finally:
            await closed()

    with (
        patch.object(main_module, "AsyncS3Client", return_value=normal_s3),
        patch.object(main_module, "get_s3_client_instance", return_value=normal_s3),
        patch.object(main_module.RedisService, "create", new=AsyncMock(return_value=redis)),
        patch.object(main_module, "set_s3_client_instance"),
        patch.object(main_module, "set_redis_service"),
        patch.object(main_module, "set_presigned_cache_service"),
        patch("viewport.zip_storage._new_client", side_effect=client_context) as create_client,
    ):
        async with main_module.lifespan(app):
            create_client.assert_not_called()
            scope = {"app": app}
            transport = await get_zip_s3_client(scope)
            for key in ("first", "second"):
                result = await transport.get_object(Bucket="bucket", Key=key)
                result["Body"].close()
            assert await get_zip_s3_client(scope) is transport
            closed.assert_not_awaited()

    create_client.assert_called_once()
    closed.assert_awaited_once_with()
    assert body.close.call_count == 2
    normal_s3.close.assert_awaited_once()
    redis.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("zip_close_error", [RuntimeError("ZIP close failed"), TimeoutError("ZIP close timed out")])
async def test_zip_shutdown_failure_does_not_skip_ordinary_service_cleanup(main_module: object, zip_close_error: Exception) -> None:
    app = FastAPI()
    normal_s3 = MagicMock(configure_bucket_cors=AsyncMock(), close=AsyncMock())
    redis = MagicMock(is_available=True, close=AsyncMock())

    @asynccontextmanager
    async def failing_zip_lifespan(_app):
        yield
        raise zip_close_error

    with (
        patch.object(main_module, "AsyncS3Client", return_value=normal_s3),
        patch.object(main_module, "get_s3_client_instance", return_value=normal_s3),
        patch.object(main_module.RedisService, "create", new=AsyncMock(return_value=redis)),
        patch.object(main_module, "set_s3_client_instance"),
        patch.object(main_module, "set_redis_service"),
        patch.object(main_module, "set_presigned_cache_service"),
        patch.object(main_module, "zip_s3_lifespan", failing_zip_lifespan),
        patch.object(main_module, "logger"),
        pytest.raises(type(zip_close_error), match=str(zip_close_error)),
    ):
        async with main_module.lifespan(app):
            pass

    normal_s3.close.assert_awaited_once()
    redis.close.assert_awaited_once()
