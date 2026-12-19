"""
Tests for AsyncS3Client

This module contains unit and integration tests for the AsyncS3Client service.
Tests use mocking for unit tests. Each test mocks _get_s3_client() to provide
fresh context managers for async operations, reflecting the per-operation session
creation strategy used by AsyncS3Client.
"""

import io
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from botocore.exceptions import ClientError
from prometheus_client import REGISTRY
from redis.exceptions import RedisError

from viewport.s3_service import AsyncS3Client
from viewport.services.presigned_cache import PresignedUrlCacheService
from viewport.services.redis_service import RedisService


@pytest.fixture
def mock_settings():
    """Create mock S3Settings for testing."""
    settings = MagicMock()
    settings.access_key = "test-access-key"
    settings.secret_key = "test-secret-key"
    settings.bucket = "test-bucket"
    settings.region = "us-east-1"
    settings.endpoint = "localhost:9000"
    settings.signature_version = "s3v4"
    return settings


@pytest.fixture
def s3_client(mock_settings):
    """Create an AsyncS3Client instance with mocked settings.

    The client is configured with test settings but actual S3 operations
    are mocked in individual tests.
    """
    with patch("viewport.s3_service.S3Settings", return_value=mock_settings):
        client = AsyncS3Client()
        return client


def _sample(name: str, **labels: str) -> float:
    return REGISTRY.get_sample_value(f"viewport_{name}", labels) or 0.0


@pytest.mark.asyncio
async def test_presign_metrics_count_unique_lookups_and_only_sign_misses(s3_client):
    redis = AsyncMock()
    redis.mget.return_value = ["https://cached.example", None, None]
    cache = PresignedUrlCacheService(RedisService(redis, None))
    signer = MagicMock()
    signer.generate_presigned_url.side_effect = ["https://new.example", ValueError("private-key")]
    hits = _sample("presigned_cache_lookups_total", outcome="hit")
    misses = _sample("presigned_cache_lookups_total", outcome="miss")
    signed = _sample("s3_operations_total", operation="presign_get", outcome="success")
    errors = _sample("s3_operations_total", operation="presign_get", outcome="error")
    timed = _sample("s3_operation_duration_seconds_count", operation="presign_get")

    with (
        patch("viewport.s3_service.get_presigned_cache_service", return_value=cache),
        patch.object(s3_client, "_get_presign_client", return_value=signer),
        patch.object(cache, "set_urls_batch", new_callable=AsyncMock),
    ):
        urls = await s3_client.generate_presigned_urls_batch(["cached", "cached", "new", "private-key"])

    assert urls == {"cached": "https://cached.example", "new": "https://new.example"}
    assert _sample("presigned_cache_lookups_total", outcome="hit") == hits + 1
    assert _sample("presigned_cache_lookups_total", outcome="miss") == misses + 2
    assert _sample("s3_operations_total", operation="presign_get", outcome="success") == signed + 1
    assert _sample("s3_operations_total", operation="presign_get", outcome="error") == errors + 1
    assert _sample("s3_operation_duration_seconds_count", operation="presign_get") == timed + 2


@pytest.mark.asyncio
async def test_failed_and_bypassed_cache_reads_are_not_misses():
    redis = AsyncMock()
    redis.get.side_effect = RedisError("unreachable")
    redis.mget.side_effect = RedisError("unreachable")
    cache = PresignedUrlCacheService(RedisService(redis, None))
    offline = PresignedUrlCacheService(RedisService(None, None, available=False))
    misses = _sample("presigned_cache_lookups_total", outcome="miss")
    errors = _sample("presigned_cache_lookups_total", outcome="error")
    bypassed = _sample("presigned_cache_lookups_total", outcome="bypass")
    failed = _sample("redis_operations_total", operation="mget", outcome="error")
    timed = _sample("redis_operation_duration_seconds_count", operation="mget")

    assert await cache.get_url_by_key("one") is None
    assert await cache.get_urls_batch_by_keys(["two", "three"]) == {}
    assert await offline.get_urls_batch_by_keys(["one", "two"]) == {}
    assert await offline.get_url_by_key("three") is None

    assert _sample("presigned_cache_lookups_total", outcome="miss") == misses
    assert _sample("presigned_cache_lookups_total", outcome="error") == errors + 3
    assert _sample("presigned_cache_lookups_total", outcome="bypass") == bypassed + 3
    assert _sample("redis_operations_total", operation="mget", outcome="error") == failed + 1
    assert _sample("redis_operation_duration_seconds_count", operation="mget") == timed + 1


@pytest.mark.asyncio
async def test_folder_cleanup_counts_partial_delete_error_despite_successful_response(s3_client):
    s3 = AsyncMock()
    s3.list_objects_v2.return_value = {"Contents": [{"Key": "private-key"}]}
    s3.delete_objects.return_value = {"Errors": [{"Key": "private-key", "Message": "denied"}]}
    errors = _sample("s3_operations_total", operation="delete_objects", outcome="error")
    success = _sample("s3_operations_total", operation="delete_objects", outcome="success")
    with patch.object(s3_client, "_get_s3_client") as get_client:
        get_client.return_value.__aenter__.return_value = s3
        await s3_client.delete_folder("private-prefix")

    assert _sample("s3_operations_total", operation="delete_objects", outcome="error") == errors + 1
    assert _sample("s3_operations_total", operation="delete_objects", outcome="success") == success


class TestAsyncS3ClientInit:
    """Tests for AsyncS3Client initialization."""

    def test_client_initialization(self, s3_client):
        """Test that the client initializes with correct settings."""
        assert s3_client.settings is not None
        assert s3_client.settings.bucket == "test-bucket"
        assert s3_client.settings.region == "us-east-1"

    def test_session_property_creates_session_once(self, s3_client):
        """Test that the session property creates a session once and reuses it."""
        session1 = s3_client.session
        session2 = s3_client.session
        assert session1 is session2  # Shared session for memory efficiency

    @pytest.mark.parametrize(
        "field,value", [("access_key", "new-access"), ("secret_key", "new-secret"), ("endpoint", "https://other-s3.example"), ("region", "eu-west-1"), ("signature_version", "s3")]
    )
    def test_cache_namespace_changes_with_signing_configuration(self, s3_client, mock_settings, field, value):
        original = s3_client.presigned_cache_namespace
        setattr(mock_settings, field, value)
        with patch("viewport.s3_service.S3Settings", return_value=mock_settings):
            replacement = AsyncS3Client()
        assert replacement.presigned_cache_namespace != original
        assert len(original) == 64
        assert "test-access-key" not in original
        assert "test-secret-key" not in original

    def test_cache_namespace_is_stable_across_workers(self, s3_client, mock_settings):
        with patch("viewport.s3_service.S3Settings", return_value=mock_settings):
            other_worker = AsyncS3Client()
        assert other_worker.presigned_cache_namespace == s3_client.presigned_cache_namespace

    @pytest.mark.asyncio
    @pytest.mark.parametrize("code", ["InvalidAccessKeyId", "SignatureDoesNotMatch", "InvalidToken", "ExpiredToken"])
    async def test_invalid_credentials_report_actionable_startup_error(self, s3_client, caplog, code):
        context = AsyncMock()
        context.__aenter__.return_value.put_bucket_cors.side_effect = ClientError({"Error": {"Code": code}}, "PutBucketCors")
        s3_client._get_s3_client = MagicMock(return_value=context)
        await s3_client.configure_bucket_cors()
        assert "S3 credential validation failed" in caplog.text
        assert code in caplog.text
        assert "S3_ACCESS_KEY/S3_SECRET_KEY" in caplog.text
        assert "test-secret-key" not in caplog.text


class TestAsyncS3ClientUploadFileobj:
    """Tests for upload_fileobj method."""

    @pytest.mark.asyncio
    async def test_upload_fileobj_with_file_like_object(self, s3_client):
        """Test uploading a file-like object."""
        file_content = b"test file content"
        file_obj = io.BytesIO(file_content)

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_fileobj(file_obj, "test-key.txt")

        assert result == "/test-bucket/test-key.txt"
        mock_s3_client.upload_fileobj.assert_called_once()

    @pytest.mark.asyncio
    async def test_upload_fileobj_with_bytes(self, s3_client):
        """Test uploading raw bytes."""
        file_content = b"test file content"

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_fileobj(file_content, "test-key.txt")

        assert result == "/test-bucket/test-key.txt"
        mock_s3_client.upload_fileobj.assert_called_once()

    @pytest.mark.asyncio
    async def test_upload_fileobj_with_content_type(self, s3_client):
        """Test uploading with content type."""
        file_content = b"test image content"

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_fileobj(file_content, "test-image.jpg", content_type="image/jpeg")

        assert result == "/test-bucket/test-image.jpg"
        # Verify that content type was passed in extra args
        call_args = mock_s3_client.upload_fileobj.call_args
        extra_args = call_args.kwargs.get("ExtraArgs") if call_args.kwargs else call_args[0][3]
        assert extra_args.get("ContentType") == "image/jpeg"

    @pytest.mark.asyncio
    async def test_upload_fileobj_raises_on_error(self, s3_client):
        """Test that upload raises exception on error."""
        file_content = b"test file content"

        mock_s3_client = AsyncMock()
        mock_s3_client.upload_fileobj.side_effect = Exception("Upload failed")
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(Exception, match="Upload failed"):  # noqa: B017
            await s3_client.upload_fileobj(file_content, "test-key.txt")


class TestAsyncS3ClientUploadBytes:
    """Tests for upload_bytes method."""

    @pytest.mark.asyncio
    async def test_upload_bytes_small_file_uses_put_object(self, s3_client):
        """Test that small files (<5MB) use put_object directly."""
        # Create a small file (1MB)
        file_content = b"x" * (1 * 1024 * 1024)

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_bytes(file_content, "small-file.bin")

        assert result == "/test-bucket/small-file.bin"
        # Verify put_object was called, not upload_fileobj
        mock_s3_client.put_object.assert_called_once()
        mock_s3_client.upload_fileobj.assert_not_called()

    @pytest.mark.asyncio
    async def test_upload_bytes_large_file_uses_upload_fileobj(self, s3_client):
        """Test that large files (≥5MB) fall back to upload_fileobj."""
        # Create a large file (6MB)
        file_content = b"x" * (6 * 1024 * 1024)

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_bytes(file_content, "large-file.bin")

        assert result == "/test-bucket/large-file.bin"
        # Verify upload_fileobj was called, not put_object
        mock_s3_client.upload_fileobj.assert_called_once()
        mock_s3_client.put_object.assert_not_called()

    @pytest.mark.asyncio
    async def test_upload_bytes_with_content_type(self, s3_client):
        """Test uploading small file with content type."""
        file_content = b"test image content"

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_bytes(file_content, "test-image.jpg", content_type="image/jpeg")

        assert result == "/test-bucket/test-image.jpg"
        # Verify that content type was passed
        call_args = mock_s3_client.put_object.call_args
        assert call_args.kwargs.get("ContentType") == "image/jpeg"

    @pytest.mark.asyncio
    async def test_upload_bytes_with_metadata(self, s3_client):
        """Test uploading small file with metadata."""
        file_content = b"test file content"
        metadata = {"user-id": "123", "upload-time": "2024-01-01"}

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_bytes(file_content, "test-file.txt", metadata=metadata)

        assert result == "/test-bucket/test-file.txt"
        # Verify that metadata was passed
        call_args = mock_s3_client.put_object.call_args
        assert call_args.kwargs.get("Metadata") == metadata

    @pytest.mark.asyncio
    async def test_upload_bytes_with_content_type_and_metadata(self, s3_client):
        """Test uploading small file with both content type and metadata."""
        file_content = b"test image content"
        metadata = {"user-id": "456"}

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_bytes(
            file_content,
            "test-image.png",
            content_type="image/png",
            metadata=metadata,
        )

        assert result == "/test-bucket/test-image.png"
        # Verify both content type and metadata were passed
        call_args = mock_s3_client.put_object.call_args
        assert call_args.kwargs.get("ContentType") == "image/png"
        assert call_args.kwargs.get("Metadata") == metadata

    @pytest.mark.asyncio
    async def test_upload_bytes_raises_on_error(self, s3_client):
        """Test that upload_bytes raises exception on error."""
        file_content = b"test file content"

        mock_s3_client = AsyncMock()
        mock_s3_client.put_object.side_effect = Exception("Upload failed")
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        # Test that exceptions are propagated (consistent with existing test patterns)
        with pytest.raises(Exception, match="Upload failed"):  # noqa: B017
            await s3_client.upload_bytes(file_content, "test-key.txt")

    @pytest.mark.asyncio
    async def test_upload_bytes_at_5mb_boundary(self, s3_client):
        """Test behavior at exactly 5MB boundary."""
        # Create file at exactly 5MB (should use upload_fileobj since condition is < 5MB)
        file_content = b"x" * (5 * 1024 * 1024)

        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_bytes(file_content, "5mb-file.bin")

        assert result == "/test-bucket/5mb-file.bin"
        # At exactly 5MB, the check "< 5MB" is False, so uses upload_fileobj
        mock_s3_client.upload_fileobj.assert_called_once()
        mock_s3_client.put_object.assert_not_called()


class TestAsyncS3ClientDownloadFileobj:
    """Tests for download_fileobj method."""

    @pytest.mark.asyncio
    async def test_download_fileobj(self, s3_client):
        """Test downloading a file."""
        file_content = b"test file content"

        mock_body = AsyncMock()
        mock_body.read = AsyncMock(return_value=file_content)

        mock_s3_client = AsyncMock()
        mock_s3_client.get_object = AsyncMock(return_value={"Body": mock_body})
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.download_fileobj("test-key.txt")

        assert result == file_content
        mock_s3_client.get_object.assert_called_once_with(Bucket="test-bucket", Key="test-key.txt")

    @pytest.mark.asyncio
    async def test_download_fileobj_raises_on_no_body(self, s3_client):
        """Test that download raises exception when body is None."""
        mock_s3_client = AsyncMock()
        mock_s3_client.get_object = AsyncMock(return_value={"Body": None})
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(ValueError, match="No body in response"):
            await s3_client.download_fileobj("test-key.txt")

    @pytest.mark.asyncio
    async def test_download_fileobj_raises_on_error(self, s3_client):
        """Test that download raises exception on error."""
        mock_s3_client = AsyncMock()
        mock_s3_client.get_object.side_effect = Exception("Download failed")  # noqa: B017
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(Exception, match="Download failed"):  # noqa: B017
            await s3_client.download_fileobj("test-key.txt")


class TestAsyncS3ClientDeleteFile:
    """Tests for delete_file method."""

    @pytest.mark.asyncio
    async def test_delete_file(self, s3_client):
        """Test deleting a file."""
        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        await s3_client.delete_file("test-key.txt")

        mock_s3_client.delete_object.assert_called_once_with(Bucket="test-bucket", Key="test-key.txt")

    @pytest.mark.asyncio
    async def test_delete_file_raises_on_error(self, s3_client):
        """Test that delete raises exception on error."""
        mock_s3_client = AsyncMock()
        mock_s3_client.delete_object.side_effect = Exception("Delete failed")  # noqa: B017
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(Exception, match="Delete failed"):  # noqa: B017
            await s3_client.delete_file("test-key.txt")


class TestAsyncS3ClientFileExists:
    """Tests for file_exists method."""

    @pytest.mark.asyncio
    async def test_file_exists_returns_true(self, s3_client):
        """Test that file_exists returns True when file exists."""
        mock_s3_client = AsyncMock()
        mock_s3_client.head_object = AsyncMock(return_value={"ContentLength": 100})
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.file_exists("test-key.txt")

        assert result is True
        mock_s3_client.head_object.assert_called_once_with(Bucket="test-bucket", Key="test-key.txt")

    @pytest.mark.asyncio
    async def test_file_exists_raises_on_error(self, s3_client):
        """Test that file_exists raises exception on other errors."""
        mock_s3_client = AsyncMock()
        mock_s3_client.head_object.side_effect = Exception("Connection error")  # noqa: B017
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(Exception, match="Connection error"):  # noqa: B017
            await s3_client.file_exists("test-key.txt")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("error_code", ["404", "NoSuchKey", "NotFound"])
    async def test_file_exists_returns_false_for_missing_object_client_errors(self, s3_client, error_code: str):
        """Missing-object ClientError variants return False."""
        mock_s3_client = AsyncMock()
        mock_s3_client.head_object.side_effect = ClientError(
            {"Error": {"Code": error_code, "Message": "missing"}},
            "HeadObject",
        )
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        assert await s3_client.file_exists("missing-key.txt") is False


class TestAsyncS3ClientRenameFile:
    """Tests for rename_file method."""

    @pytest.mark.asyncio
    async def test_rename_file(self, s3_client):
        """Test renaming a file."""
        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        await s3_client.rename_file("old-key.txt", "new-key.txt")

        # Verify copy was called
        mock_s3_client.copy_object.assert_called_once_with(
            CopySource={"Bucket": "test-bucket", "Key": "old-key.txt"},
            Bucket="test-bucket",
            Key="new-key.txt",
        )
        # Verify delete was called
        mock_s3_client.delete_object.assert_called_once_with(Bucket="test-bucket", Key="old-key.txt")

    @pytest.mark.asyncio
    async def test_rename_file_raises_on_error(self, s3_client):
        """Test that rename raises exception on error."""
        mock_s3_client = AsyncMock()
        mock_s3_client.copy_object.side_effect = Exception("Rename failed")  # noqa: B017
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(Exception, match="Rename failed"):  # noqa: B017
            await s3_client.rename_file("old-key.txt", "new-key.txt")


class TestAsyncS3ClientRetryLogic:  # TODO REMOVE
    """Tests for retry logic on transient errors."""

    @pytest.mark.asyncio
    async def test_upload_retries_on_unauthorized_access(self, s3_client):
        """Test that upload retries on UnauthorizedAccess error."""
        from botocore.exceptions import ClientError

        file_content = b"test file content"

        # First call fails with UnauthorizedAccess, second succeeds
        mock_s3_client = AsyncMock()
        error_response = {"Error": {"Code": "UnauthorizedAccess"}}
        mock_s3_client.upload_fileobj.side_effect = [
            ClientError(error_response, "PutObject"),
            None,  # Success on retry
        ]

        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        result = await s3_client.upload_fileobj(file_content, "test-key.txt")

        assert result == "/test-bucket/test-key.txt"
        # Should be called twice (once fails, once succeeds)
        assert mock_s3_client.upload_fileobj.call_count == 2

    @pytest.mark.asyncio
    async def test_upload_fails_after_max_retries(self, s3_client):
        """Test that upload fails after max retries."""
        from botocore.exceptions import ClientError

        file_content = b"test file content"

        mock_s3_client = AsyncMock()
        error_response = {"Error": {"Code": "UnauthorizedAccess"}}
        # All attempts fail
        mock_s3_client.upload_fileobj.side_effect = ClientError(error_response, "PutObject")

        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(ClientError):
            await s3_client.upload_fileobj(file_content, "test-key.txt")

        # Should be called 3 times (max retries)
        assert mock_s3_client.upload_fileobj.call_count == 3

    @pytest.mark.asyncio
    async def test_upload_does_not_retry_non_transient_errors(self, s3_client):
        """Test that upload does not retry on non-transient errors."""
        file_content = b"test file content"

        mock_s3_client = AsyncMock()
        mock_s3_client.upload_fileobj.side_effect = Exception("Invalid bucket")

        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None

        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        with pytest.raises(Exception, match="Invalid bucket"):
            await s3_client.upload_fileobj(file_content, "test-key.txt")

        # Should only be called once (no retry for non-transient error)
        assert mock_s3_client.upload_fileobj.call_count == 1


class TestAsyncS3ClientClose:
    """Tests for close method."""

    @pytest.mark.asyncio
    async def test_close(self, s3_client):
        """Test that close sets session to None."""
        s3_client._session = MagicMock()
        mock_presign = MagicMock()
        s3_client._presign_client = mock_presign

        await s3_client.close()

        assert s3_client._session is None
        mock_presign.close.assert_called_once()
        assert s3_client._presign_client is None


class TestPresignedURLCaching:
    """Tests for presigned URL caching with new service architecture."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("mode", ["single", "batch", "dispositions"])
    async def test_credentials_rotation_ignores_old_cached_urls(self, s3_client, mock_settings, mode):
        store = {}
        redis = MagicMock()
        redis.is_available = True
        redis.get = AsyncMock(side_effect=lambda key, **kwargs: store.get(key))
        redis.mget = AsyncMock(side_effect=lambda keys, **kwargs: {key: store[key] for key in keys if key in store})
        pipe = MagicMock()
        pipe.set.side_effect = lambda key, value, **kwargs: store.update({key: value})
        pipe.execute = AsyncMock()
        context = AsyncMock()
        context.__aenter__.return_value = pipe
        redis.pipeline.return_value = context

        key = "photo_thumbnail.avif"
        disposition = 'inline; filename="photo.avif"' if mode == "dispositions" else None
        old_cache = PresignedUrlCacheService(redis, signing_namespace=s3_client.presigned_cache_namespace)
        await old_cache.set_url(mock_settings.bucket, key, disposition, "https://s3.example/old-signature", 7200)
        # Existing unnamespaced entries from deployments before this fix must also be ignored.
        legacy_cache = PresignedUrlCacheService(redis)
        await legacy_cache.set_url(mock_settings.bucket, key, disposition, "https://s3.example/legacy-signature", 7200)
        mock_settings.access_key = "replacement-access-key"
        with patch("viewport.s3_service.S3Settings", return_value=mock_settings):
            replacement = AsyncS3Client()
        new_cache = PresignedUrlCacheService(redis, signing_namespace=replacement.presigned_cache_namespace)

        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=new_cache),
            patch.object(replacement, "_generate_presigned_url_sync", return_value="https://s3.example/new-signature") as sign,
        ):
            for _ in range(2):
                if mode == "single":
                    result = await replacement.generate_presigned_url(key)
                elif mode == "batch":
                    result = (await replacement.generate_presigned_urls_batch([key]))[key]
                else:
                    result = (await replacement.generate_presigned_urls_batch_for_dispositions({key: disposition}))[key]
                assert result == "https://s3.example/new-signature"
            sign.assert_called_once()
        assert await old_cache.get_url(mock_settings.bucket, key, disposition) == "https://s3.example/old-signature"

    @pytest.mark.asyncio
    async def test_generate_presigned_url_cache_hit(self, s3_client):
        """Test that cache hit returns cached URL."""
        mock_cache = MagicMock()
        mock_cache.build_cache_key = MagicMock(return_value="cache_key")
        mock_cache.get_url_by_key = AsyncMock(return_value="https://cached-url.example.com")

        with patch("viewport.s3_service.get_presigned_cache_service", return_value=mock_cache):
            result = await s3_client.generate_presigned_url("test-key.jpg")

            assert result == "https://cached-url.example.com"
            mock_cache.get_url_by_key.assert_called_once_with("cache_key")

    @pytest.mark.asyncio
    async def test_generate_presigned_url_cache_miss(self, s3_client):
        """Test that cache miss generates new URL and caches it."""
        mock_cache = MagicMock()
        mock_cache.build_cache_key = MagicMock(return_value="cache_key")
        mock_cache.get_url_by_key = AsyncMock(return_value=None)
        mock_cache.set_url_by_key = AsyncMock()

        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=mock_cache),
            patch.object(s3_client, "_generate_presigned_url_sync", return_value="https://new-url.example.com"),
        ):
            result = await s3_client.generate_presigned_url("test-key.jpg", expires_in=3600)

            assert result == "https://new-url.example.com"
            mock_cache.set_url_by_key.assert_called_once_with("cache_key", "https://new-url.example.com", 3600)

    @pytest.mark.asyncio
    async def test_generate_presigned_url_no_cache_service(self, s3_client):
        """Test that URL generation works without cache service."""
        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=None),
            patch.object(s3_client, "_generate_presigned_url_sync", return_value="https://direct-url.example.com"),
        ):
            result = await s3_client.generate_presigned_url("test-key.jpg")

            assert result == "https://direct-url.example.com"

    @pytest.mark.asyncio
    async def test_generate_presigned_url_generation_exception(self, s3_client):
        """Test that URL generation exceptions are logged and re-raised."""
        mock_cache = MagicMock()
        mock_cache.build_cache_key = MagicMock(return_value="cache_key")
        mock_cache.get_url_by_key = AsyncMock(return_value=None)

        generation_error = Exception("S3 presign failed")

        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=mock_cache),
            patch.object(s3_client, "_generate_presigned_url_sync", side_effect=generation_error),
            patch("viewport.s3_service.logger") as mock_logger,
        ):
            with pytest.raises(Exception) as exc_info:
                await s3_client.generate_presigned_url("test-key.jpg")

            assert exc_info.value == generation_error
            mock_logger.error.assert_any_call(
                "Failed to generate presigned URL for %s: %s",
                "test-key.jpg",
                generation_error,
            )

    @pytest.mark.asyncio
    async def test_generate_presigned_urls_batch_with_cache(self, s3_client):
        """Test batch URL generation uses cache."""
        mock_cache = MagicMock()
        mock_cache.build_cache_key = MagicMock(side_effect=lambda b, k, d: f"cache:{k}")
        mock_cache.get_urls_batch_by_keys = AsyncMock(return_value={"cache:key1.jpg": "https://cached1.example.com"})
        mock_cache.set_urls_batch = AsyncMock()

        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=mock_cache),
            patch.object(s3_client, "_generate_presigned_urls_sync", return_value={"key2.jpg": "https://new2.example.com"}),
        ):
            result = await s3_client.generate_presigned_urls_batch(["key1.jpg", "key2.jpg"])

            assert len(result) == 2
            assert result["key1.jpg"] == "https://cached1.example.com"
            assert result["key2.jpg"] == "https://new2.example.com"
            mock_cache.set_urls_batch.assert_called_once()

    @pytest.mark.asyncio
    async def test_generate_presigned_urls_batch_no_cache(self, s3_client):
        """Test batch URL generation without cache service."""
        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=None),
            patch.object(s3_client, "_generate_presigned_urls_sync") as mock_generate,
        ):
            mock_generate.return_value = {
                "key1.jpg": "https://url1.example.com",
                "key2.jpg": "https://url2.example.com",
            }

            result = await s3_client.generate_presigned_urls_batch(["key1.jpg", "key2.jpg"])

            assert len(result) == 2
            assert result["key1.jpg"] == "https://url1.example.com"
            assert result["key2.jpg"] == "https://url2.example.com"

    @pytest.mark.asyncio
    async def test_generate_presigned_urls_batch_for_dispositions_with_cache(self, s3_client):
        """Test disposition-specific batch generation with cache."""
        mock_cache = MagicMock()
        mock_cache.build_cache_key = MagicMock(side_effect=lambda b, k, d: f"cache:{k}:{d[:4] if d else 'none'}")
        mock_cache.get_urls_batch_by_keys = AsyncMock(return_value={})
        mock_cache.set_urls_batch = AsyncMock()

        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=mock_cache),
            patch.object(s3_client, "_generate_presigned_urls_with_dispositions_sync") as mock_generate,
        ):
            mock_generate.return_value = {
                "photo1.jpg": "https://url1.example.com",
                "photo2.jpg": "https://url2.example.com",
            }

            key_dispositions = {
                "photo1.jpg": "attachment; filename=photo1.jpg",
                "photo2.jpg": "attachment; filename=photo2.jpg",
            }
            result = await s3_client.generate_presigned_urls_batch_for_dispositions(key_dispositions)

            assert len(result) == 2
            mock_cache.set_urls_batch.assert_called_once()

    @pytest.mark.asyncio
    async def test_generate_presigned_urls_batch_for_dispositions_no_cache(self, s3_client):
        """Test disposition-specific batch generation falls back to direct generation without cache."""
        key_dispositions = {
            "photo1.jpg": "attachment; filename=photo1.jpg",
            "photo2.jpg": "inline; filename=photo2.jpg",
        }

        with (
            patch("viewport.s3_service.get_presigned_cache_service", return_value=None),
            patch.object(s3_client, "_generate_presigned_urls_with_dispositions_sync") as mock_generate,
        ):
            mock_generate.return_value = {
                "photo1.jpg": "https://url1.example.com",
                "photo2.jpg": "https://url2.example.com",
            }

            result = await s3_client.generate_presigned_urls_batch_for_dispositions(key_dispositions)

            assert len(result) == 2
            assert result["photo1.jpg"] == "https://url1.example.com"
            assert result["photo2.jpg"] == "https://url2.example.com"
            mock_generate.assert_called_once_with(list(key_dispositions.items()), 7200)

    @pytest.mark.asyncio
    async def test_clear_presigned_cache_for_object_keys(self, s3_client):
        """Test clearing cache for object keys."""
        mock_cache = MagicMock()
        mock_cache.clear_urls_for_object_keys = AsyncMock()

        with patch("viewport.s3_service.get_presigned_cache_service", return_value=mock_cache):
            await s3_client.clear_presigned_cache_for_object_keys(["key1.jpg", "key2.jpg"])

            mock_cache.clear_urls_for_object_keys.assert_called_once_with(s3_client.settings.bucket, ["key1.jpg", "key2.jpg"])

    @pytest.mark.asyncio
    async def test_clear_presigned_cache_for_object_keys_no_cache(self, s3_client):
        """Test clearing cache when cache service unavailable."""
        with patch("viewport.s3_service.get_presigned_cache_service", return_value=None):
            # Should not raise
            await s3_client.clear_presigned_cache_for_object_keys(["key1.jpg", "key2.jpg"])

    @pytest.mark.asyncio
    async def test_list_object_keys_initialization(self, s3_client):
        """Test that list_object_keys returns a list of object keys for the given prefix."""
        mock_s3_client = AsyncMock()
        mock_context = AsyncMock()
        mock_context.__aenter__.return_value = mock_s3_client
        mock_context.__aexit__.return_value = None
        s3_client._get_s3_client = MagicMock(return_value=mock_context)

        mock_s3_client.list_objects_v2.return_value = {
            "Contents": [
                {"Key": "prefix/photo1.jpg"},
                {"Key": "prefix/photo2.jpg"},
            ],
            "IsTruncated": False,
        }

        result = await s3_client.list_object_keys("prefix/")

        assert isinstance(result, list)
        assert len(result) == 2
        assert result[0] == "prefix/photo1.jpg"
        assert result[1] == "prefix/photo2.jpg"
