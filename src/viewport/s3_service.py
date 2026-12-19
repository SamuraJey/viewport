"""
Asynchronous S3 Client Service

This module provides an async-first S3 client that uses aioboto3 for
non-blocking S3 operations. The client is designed to be used as an application
singleton via dependency injection.
"""

import asyncio
import hashlib
import hmac
import io
import json
import logging
from collections.abc import AsyncIterator, Mapping
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from typing import TYPE_CHECKING, Any, BinaryIO, cast

import aioboto3
import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config
from botocore.exceptions import ClientError

from viewport.s3_utils import S3Settings
from viewport.services.presigned_cache import get_presigned_cache_service
from viewport.storage_metrics import PRESIGNED_CACHE_LOOKUPS, S3Operation, s3_operation

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client


class AsyncS3Client:
    """Asynchronous S3 Client

    This client maintains a shared aioboto3.Session for memory efficiency.
    Uses small connection pool with aggressive connection reuse timeout
    and exponential backoff retry logic to handle transient errors under
    high concurrency without memory leaks.

    All methods are async-first and do not block the event loop.
    """

    def __init__(self) -> None:
        """Initialize the AsyncS3Client with configuration from environment."""
        self.settings = S3Settings()
        self._session: aioboto3.Session | None = None
        self._endpoint_url = self._get_endpoint_url()
        # Use aggressive connection pooling configuration:
        # - Small pool size (15 connections max)
        # - Read timeout forces connections to close after idle period
        # - Standard retries with exponential backoff for transient errors
        self._config = Config(
            signature_version=self.settings.signature_version,
            max_pool_connections=15,  # Small pool to avoid memory bloat
            retries={"max_attempts": 3, "mode": "standard"},
            connect_timeout=10,
            read_timeout=10,  # Shorter timeout to close idle connections faster
            s3={"addressing_style": "path"},
        )
        self._presign_client: "S3Client | None" = None
        # Optimized transfer config for faster uploads:
        # - Lower threshold to start multipart sooner (5MB vs 8MB)
        # - Larger chunk size for fewer round trips (8MB)
        # - Higher concurrency for parallel part uploads
        self._transfer_config = TransferConfig(
            multipart_threshold=5 * 1024 * 1024,  # 5MB - start multipart earlier
            multipart_chunksize=8 * 1024 * 1024,  # 8MB chunks for fewer round trips
            max_concurrency=20,  # Higher concurrency for parallel part uploads
            use_threads=False,  # Use asyncio instead of threads to avoid overhead
        )
        # Small file config - skip multipart overhead for small files
        self._small_transfer_config = TransferConfig(
            multipart_threshold=50 * 1024 * 1024,  # 50MB threshold ensures small files (<5MB) never use multipart, even with overhead
            use_threads=False,
        )
        logger.info("AsyncS3Client initialized: endpoint=%s, bucket=%s, region=%s", self._endpoint_url, self.settings.bucket, self.settings.region)

    def _get_endpoint_url(self) -> str | None:
        """Get the endpoint URL with protocol if needed."""
        endpoint = cast(str, self.settings.endpoint)
        use_ssl = self.settings.use_ssl
        if not endpoint.startswith(("http://", "https://")):
            protocol = "https" if use_ssl else "http"
            return f"{protocol}://{endpoint}"
        return cast(str, endpoint)

    @property
    def presigned_cache_namespace(self) -> str:
        """Isolate cached URLs by signing configuration without exposing credentials."""
        context = json.dumps([self._endpoint_url, self.settings.access_key, self.settings.region, self.settings.signature_version])
        return hmac.new(self.settings.secret_key.encode("utf-8"), context.encode("utf-8"), hashlib.sha256).hexdigest()

    @property
    def session(self) -> aioboto3.Session:
        """Get or create the shared aioboto3 session.

        The session is created once and reused for all operations.
        Memory is managed through connection pooling limits and timeouts.
        """
        if self._session is None:
            self._session = aioboto3.Session(
                aws_access_key_id=self.settings.access_key,
                aws_secret_access_key=self.settings.secret_key,
                region_name=self.settings.region,
            )
        return self._session

    def _get_s3_client(self) -> AbstractAsyncContextManager[Any]:
        """Get configured S3 client context manager from shared session.

        Uses the shared session but creates a new client for each operation.
        Context manager ensures proper resource cleanup.

        Usage: async with self._get_s3_client() as s3:
        """
        return cast(AbstractAsyncContextManager[Any], self.session.client("s3", endpoint_url=self._endpoint_url, config=self._config))

    @asynccontextmanager
    async def _operation(self, operation: S3Operation) -> AsyncIterator[Any]:
        """Include opening and closing the client in single-operation timings."""
        with s3_operation(operation):
            async with self._get_s3_client() as s3:
                yield s3

    def _get_presign_client(self) -> "S3Client":
        if self._presign_client is None:
            self._presign_client = boto3.client(
                "s3",
                endpoint_url=self._endpoint_url,
                aws_access_key_id=self.settings.access_key,
                aws_secret_access_key=self.settings.secret_key,
                region_name=self.settings.region,
                config=self._config,
            )
        return cast("S3Client", self._presign_client)

    async def configure_bucket_cors(self) -> None:
        """Ensure bucket CORS exposes ETag for multipart PUT responses.

        Without ExposeHeaders=['ETag'], browsers cannot read the ETag from
        cross-origin PUT responses, breaking multipart upload completion.
        """
        cors_config = {
            "CORSRules": [
                {
                    "AllowedOrigins": ["*"],
                    "AllowedMethods": ["GET", "PUT", "POST", "HEAD", "DELETE"],
                    "AllowedHeaders": ["*"],
                    "ExposeHeaders": ["ETag"],
                    "MaxAgeSeconds": 3600,
                }
            ]
        }
        try:
            async with self._operation("put_bucket_cors") as s3:
                await s3.put_bucket_cors(Bucket=self.settings.bucket, CORSConfiguration=cors_config)
            logger.info("Bucket CORS configured with ETag exposure")
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "Unknown")
            if code in {"InvalidAccessKeyId", "SignatureDoesNotMatch", "InvalidToken", "ExpiredToken"}:
                logger.error(
                    "S3 credential validation failed during bucket CORS setup (%s): endpoint=%s, bucket=%s. "
                    "Check S3_ACCESS_KEY/S3_SECRET_KEY and the S3 endpoint routing, then restart backend and workers. "
                    "Presigned URLs are generated locally and may fail until credentials are corrected.",
                    code,
                    self._endpoint_url,
                    self.settings.bucket,
                )
            else:
                logger.warning("Failed to configure bucket CORS (ETag exposure): %s", e)
        except Exception as e:
            logger.warning("Failed to configure bucket CORS (ETag exposure): %s", e)

    def _generate_presigned_url_sync(
        self,
        key: str,
        expires_in: int = 7200,
        response_content_disposition: str | None = None,
    ) -> str:
        with s3_operation("presign_get"):
            s3_client = self._get_presign_client()
            params = {"Bucket": self.settings.bucket, "Key": key}
            if response_content_disposition:
                params["ResponseContentDisposition"] = response_content_disposition
            url = s3_client.generate_presigned_url(
                "get_object",
                Params=params,
                ExpiresIn=expires_in,
            )
            return str(url)

    async def upload_fileobj(
        self,
        file_obj: BinaryIO | bytes,
        key: str,
        content_type: str | None = None,
        metadata: dict[str, str] | None = None,
        file_size: int | None = None,
        cache_control: str | None = None,
    ) -> str:
        """Upload a file object to S3.

        Args:
            file_obj: File-like object or bytes to upload
            key: S3 object key
            content_type: Optional Content-Type header (e.g., 'image/avif')
            metadata: Optional metadata to attach to the object
            file_size: Optional file size hint for transfer config optimization
            cache_control: Optional Cache-Control header (e.g., 'public, max-age=31536000, immutable')

        Returns:
            S3 object path

        Raises:
            Exception: If upload fails after retries
        """
        # Normalize bytes to file-like object
        if isinstance(file_obj, bytes):
            file_obj = io.BytesIO(file_obj)
        else:
            # Ensure file pointer is at the beginning for streaming uploads
            if hasattr(file_obj, "seek"):
                file_obj.seek(0)

        extra_args: dict[str, str | dict[str, str]] = {}
        if content_type:
            extra_args["ContentType"] = content_type
        if metadata:
            extra_args["Metadata"] = metadata
        if cache_control:
            extra_args["CacheControl"] = cache_control

        # Choose transfer config based on file size
        # Small files (<5MB) skip multipart overhead entirely
        transfer_config = self._small_transfer_config if (file_size and file_size < 5 * 1024 * 1024) else self._transfer_config

        # Retry with exponential backoff for transient errors
        max_retries = 3
        for attempt in range(max_retries):
            try:
                # Reset file pointer for retry
                if hasattr(file_obj, "seek"):
                    file_obj.seek(0)

                async with self._operation("upload_fileobj") as s3:
                    await s3.upload_fileobj(
                        file_obj,
                        self.settings.bucket,
                        key,
                        ExtraArgs=extra_args if extra_args else None,
                        Config=transfer_config,
                    )
                logger.debug("Successfully uploaded object: %s", key)
                return f"/{self.settings.bucket}/{key}"
            except ClientError as e:
                error_code = e.response.get("Error", {}).get("Code", "")

                # Retry on transient errors (UnauthorizedAccess, ServiceUnavailable, etc.)
                is_transient = error_code in [
                    "UnauthorizedAccess",
                    "ServiceUnavailable",
                    "RequestTimeout",
                    "SlowDown",
                ]

                if is_transient and attempt < max_retries - 1:
                    wait_time = 0.5 * (2**attempt)  # Exponential backoff: 0.5s, 1s, 2s
                    logger.warning("Transient error uploading %s (attempt %s/%s): %s. Retrying in %ss...", key, attempt + 1, max_retries, e, wait_time)
                    await asyncio.sleep(wait_time)
                    continue
                else:
                    logger.error("Failed to upload object %s: %s", key, e)
                    raise
            except Exception as e:
                logger.error("Failed to upload object %s: %s", key, e)
                raise

        raise RuntimeError(f"Failed to upload object {key} after {max_retries} attempts")

    async def upload_bytes(
        self,
        data: bytes,
        key: str,
        content_type: str | None = None,
        metadata: dict[str, str] | None = None,
    ) -> str:
        """Upload bytes directly to S3 - optimized for small files.

        This is faster than upload_fileobj for small files as it:
        - Avoids SpooledTemporaryFile overhead
        - Uses put_object for small files (single request)
        - Falls back to upload_fileobj for large files

        Args:
            data: Bytes to upload
            key: S3 object key
            content_type: Optional Content-Type header
            metadata: Optional metadata to attach

        Returns:
            S3 object path
        """
        file_size = len(data)

        # For small files (<5MB), use put_object directly - single request, fastest
        if file_size < 5 * 1024 * 1024:
            extra_args: dict[str, str | dict[str, str]] = {}
            if content_type:
                extra_args["ContentType"] = content_type
            if metadata:
                extra_args["Metadata"] = metadata

            try:
                async with self._operation("put_object") as s3:
                    await s3.put_object(
                        Bucket=self.settings.bucket,
                        Key=key,
                        Body=data,
                        **extra_args,
                    )
                logger.debug("Successfully uploaded object via put_object: %s", key)
                return f"/{self.settings.bucket}/{key}"
            except Exception as e:
                logger.error("Failed to upload object %s: %s", key, e)
                raise

        # For larger files, use the streaming upload
        return await self.upload_fileobj(data, key, content_type, metadata, file_size)

    async def download_fileobj(self, key: str) -> bytes:
        """Download a file from S3.

        Args:
            key: S3 object key

        Returns:
            File contents as bytes

        Raises:
            Exception: If download fails
        """
        try:
            async with self._operation("download_fileobj") as s3:
                response = await s3.get_object(Bucket=self.settings.bucket, Key=key)
                # Read the body stream
                body = response.get("Body")
                if body is None:
                    raise ValueError(f"No body in response for key {key}")
                content: bytes = await body.read()
            logger.info("Successfully downloaded object: %s", key)
            return content
        except Exception as e:
            logger.error("Failed to download object %s: %s", key, e)
            raise

    async def delete_file(self, key: str) -> None:
        """Delete a file from S3.

        Args:
            key: S3 object key

        Raises:
            Exception: If deletion fails
        """
        try:
            async with self._operation("delete_object") as s3:
                await s3.delete_object(Bucket=self.settings.bucket, Key=key)
            logger.info("Successfully deleted object: %s", key)
        except Exception as e:
            logger.error("Failed to delete object %s: %s", key, e)
            raise

    async def file_exists(self, key: str) -> bool:
        """Check if a file exists in S3.

        Args:
            key: S3 object key

        Returns:
            True if file exists, False otherwise
        """
        with s3_operation("file_exists") as attempt:
            try:
                async with self._get_s3_client() as s3:
                    await s3.head_object(Bucket=self.settings.bucket, Key=key)
                return True
            except ClientError as e:
                error_code = e.response.get("Error", {}).get("Code") if isinstance(getattr(e, "response", None), dict) else None
                if error_code in {"404", "NoSuchKey", "NotFound"}:
                    attempt.outcome = "not_found"
                    return False
                logger.error("Failed to check if object exists %s: %s", key, e)
                raise

    async def head_object(self, key: str) -> dict:
        """Get object metadata without downloading the file

        Args:
            key: S3 object key

        Returns:
            Object metadata dict with ContentLength, ContentType, etc.

        Raises:
            ClientError: If object doesn't exist or other S3 error
        """
        try:
            async with self._operation("head_object") as s3:
                response = await s3.head_object(Bucket=self.settings.bucket, Key=key)
            return cast(dict[str, Any], response)
        except ClientError as e:
            logger.error("Failed to head object %s: %s", key, e)
            raise

    async def rename_file(self, old_key: str, new_key: str) -> None:
        """Rename a file in S3 by copying to new key and deleting old key.

        Args:
            old_key: Current S3 object key
            new_key: New S3 object key

        Raises:
            Exception: If rename fails
        """
        try:
            async with self._get_s3_client() as s3:
                # Copy object to new key
                copy_source = {"Bucket": self.settings.bucket, "Key": old_key}
                with s3_operation("copy_object"):
                    await s3.copy_object(
                        CopySource=copy_source,
                        Bucket=self.settings.bucket,
                        Key=new_key,
                    )
                with s3_operation("delete_object"):
                    await s3.delete_object(Bucket=self.settings.bucket, Key=old_key)
            logger.info("Successfully renamed object from %s to %s", old_key, new_key)
        except Exception as e:
            logger.error("Failed to rename object from %s to %s: %s", old_key, new_key, e)
            raise

    async def delete_folder(self, prefix: str) -> None:
        """Delete all objects with a given prefix (folder) from S3.

        Args:
            prefix: The folder prefix to delete (e.g., 'gallery_id/')

        Raises:
            Exception: If deletion fails
        """
        try:
            async with self._get_s3_client() as s3:
                # List all objects with the given prefix
                objects_to_delete = []
                continuation_token = None

                while True:
                    # Build list parameters
                    list_params: dict = {
                        "Bucket": self.settings.bucket,
                        "Prefix": prefix,
                    }
                    if continuation_token:
                        list_params["ContinuationToken"] = continuation_token

                    # List objects
                    with s3_operation("list_objects_v2"):
                        response = await s3.list_objects_v2(**list_params)

                    # Collect objects
                    if "Contents" in response:
                        objects_to_delete.extend([obj["Key"] for obj in response["Contents"]])

                    # Check if there are more pages
                    if not response.get("IsTruncated"):
                        break

                    continuation_token = response.get("NextContinuationToken")

                # Delete all objects if any were found
                if objects_to_delete:
                    deleted_count = 0
                    # Delete objects in batches (S3 API allows up to 1000 objects per delete_objects call)
                    batch_size = 1000
                    for i in range(0, len(objects_to_delete), batch_size):
                        batch = objects_to_delete[i : i + batch_size]
                        try:
                            # Prepare delete request for batch
                            delete_request = {"Objects": [{"Key": key} for key in batch]}
                            with s3_operation("delete_objects") as attempt:
                                response = await s3.delete_objects(Bucket=self.settings.bucket, Delete=delete_request)
                                if response.get("Errors"):
                                    attempt.outcome = "error"

                            # Count successfully deleted objects
                            if "Deleted" in response:
                                deleted_count += len(response["Deleted"])

                            # Log any errors that occurred during batch delete
                            if "Errors" in response:
                                for error in response["Errors"]:
                                    logger.warning("Failed to delete object %s: %s", error["Key"], error["Message"])
                        except Exception:
                            logger.exception("Failed to delete batch of objects")
                            # Continue with next batch even if one fails

                    logger.info("Successfully deleted %d/%d objects with prefix %s", deleted_count, len(objects_to_delete), prefix)
                else:
                    logger.info("No objects found with prefix %s", prefix)
        except Exception as e:
            logger.error("Failed to delete folder with prefix %s: %s", prefix, e)
            raise

    async def close(self) -> None:
        """Close the session and clean up resources."""
        if self._session is not None:
            logger.info("Closing AsyncS3Client session")
            # aioboto3 sessions are cleaned up automatically but we can help
            self._session = None
        if self._presign_client is not None:
            self._presign_client.close()
            self._presign_client = None

    async def generate_presigned_url(self, key: str, expires_in: int = 7200, response_content_disposition: str | None = None) -> str:
        """Generate a presigned URL for direct S3 access to an object.

        Args:
            key: S3 object key
            expires_in: URL expiration time in seconds (default: 2 hours)

        Returns:
            Presigned URL string

        Raises:
            Exception: If URL generation fails
        """
        cache = get_presigned_cache_service()

        if cache is not None:
            cache_key = cache.build_cache_key(self.settings.bucket, key, response_content_disposition)
            cached = await cache.get_url_by_key(cache_key)
            if cached:
                logger.debug("Using cached presigned URL for: %s", key)
                return cached
        else:
            PRESIGNED_CACHE_LOOKUPS.labels("bypass").inc()
            cache_key = None

        try:
            url = await asyncio.to_thread(
                self._generate_presigned_url_sync,
                key,
                expires_in,
                response_content_disposition,
            )

            if cache is not None and cache_key is not None:
                await cache.set_url_by_key(cache_key, url, expires_in)

            logger.debug("Generated presigned URL for: %s", key)
            return url
        except Exception as e:
            logger.error("Failed to generate presigned URL for %s: %s", key, e)
            raise

    async def generate_presigned_url_async(self, key: str, expires_in: int = 7200, response_content_disposition: str | None = None) -> str:
        """Backward-compatible async alias for generate_presigned_url."""
        return await self.generate_presigned_url(key, expires_in, response_content_disposition)

    def _generate_presigned_urls_sync(
        self,
        keys: list[str],
        expires_in: int = 7200,
        response_content_disposition: str | None = None,
    ) -> dict[str, str]:
        """Generate multiple presigned URLs in one synchronous batch.

        Presigning is local CPU work, not network I/O. Running the whole batch in one
        worker thread avoids the overhead of spawning hundreds of `to_thread` jobs.
        """
        urls: dict[str, str] = {}
        for key in keys:
            try:
                urls[key] = self._generate_presigned_url_sync(
                    key,
                    expires_in=expires_in,
                    response_content_disposition=response_content_disposition,
                )
            except Exception as exc:
                logger.warning("Failed to generate presigned URL for %s: %s", key, exc)
        return urls

    def _generate_presigned_urls_with_dispositions_sync(
        self,
        key_dispositions: list[tuple[str, str | None]],
        expires_in: int = 7200,
    ) -> dict[str, str]:
        """Generate multiple presigned URLs with per-key content disposition in one batch."""
        urls: dict[str, str] = {}
        for key, response_content_disposition in key_dispositions:
            try:
                urls[key] = self._generate_presigned_url_sync(
                    key,
                    expires_in=expires_in,
                    response_content_disposition=response_content_disposition,
                )
            except Exception as exc:
                logger.warning("Failed to generate presigned URL for %s: %s", key, exc)
        return urls

    async def generate_presigned_urls_batch(
        self,
        keys: list[str],
        expires_in: int = 7200,
        response_content_disposition: str | None = None,
    ) -> dict[str, str]:
        """Generate presigned URLs for multiple objects concurrently."""
        if not keys:
            return {}

        cache = get_presigned_cache_service()
        unique_keys = list(dict.fromkeys(keys))

        urls: dict[str, str] = {}
        to_generate: list[str] = []

        if cache is not None:
            cache_keys = [cache.build_cache_key(self.settings.bucket, key, response_content_disposition) for key in unique_keys]
            cache_key_by_object_key = dict(zip(unique_keys, cache_keys, strict=False))
            cached_by_cache_key = await cache.get_urls_batch_by_keys(cache_keys)

            for key in unique_keys:
                cached = cached_by_cache_key.get(cache_key_by_object_key[key])
                if cached:
                    urls[key] = cached
                else:
                    to_generate.append(key)
        else:
            PRESIGNED_CACHE_LOOKUPS.labels("bypass").inc(len(unique_keys))
            cache_key_by_object_key = {}
            to_generate = unique_keys

        if to_generate:
            logger.debug("Generating %s presigned URLs, %s from cache", len(to_generate), len(urls))
            generated = await asyncio.to_thread(
                self._generate_presigned_urls_sync,
                to_generate,
                expires_in,
                response_content_disposition,
            )
            urls.update(generated)

            if cache is not None:
                await cache.set_urls_batch(
                    [(cache_key_by_object_key[key], url) for key, url in generated.items()],
                    expires_in,
                )
        else:
            logger.debug("All %s presigned URLs from cache", len(urls))

        return urls

    async def generate_presigned_urls_batch_for_dispositions(
        self,
        key_dispositions: Mapping[str, str | None],
        expires_in: int = 7200,
    ) -> dict[str, str]:
        """Generate presigned URLs for multiple objects with per-object content disposition."""
        if not key_dispositions:
            return {}

        cache = get_presigned_cache_service()

        urls: dict[str, str] = {}
        to_generate: list[tuple[str, str | None]] = []

        if cache is not None:
            cache_key_by_object_key: dict[str, str] = {key: cache.build_cache_key(self.settings.bucket, key, disposition) for key, disposition in key_dispositions.items()}
            cache_keys = list(cache_key_by_object_key.values())
            cached_by_cache_key = await cache.get_urls_batch_by_keys(cache_keys)

            for key, disposition in key_dispositions.items():
                cached = cached_by_cache_key.get(cache_key_by_object_key[key])
                if cached:
                    urls[key] = cached
                else:
                    to_generate.append((key, disposition))
        else:
            PRESIGNED_CACHE_LOOKUPS.labels("bypass").inc(len(key_dispositions))
            cache_key_by_object_key = {}
            to_generate = list(key_dispositions.items())

        if to_generate:
            generated = await asyncio.to_thread(
                self._generate_presigned_urls_with_dispositions_sync,
                to_generate,
                expires_in,
            )
            urls.update(generated)

            if cache is not None:
                await cache.set_urls_batch(
                    [(cache_key_by_object_key[key], url) for key, url in generated.items()],
                    expires_in,
                )

        return urls

    async def clear_presigned_cache_for_object_keys(self, object_keys: list[str]) -> None:
        """Clear cached presigned URLs for the given object keys."""
        cache = get_presigned_cache_service()
        if cache is not None:
            await cache.clear_urls_for_object_keys(self.settings.bucket, object_keys)

    async def list_object_keys(self, prefix: str) -> list[str]:
        """List all object keys for a prefix."""
        object_keys: list[str] = []
        continuation_token: str | None = None

        async with self._get_s3_client() as s3:
            while True:
                list_params: dict[str, Any] = {
                    "Bucket": self.settings.bucket,
                    "Prefix": prefix,
                }
                if continuation_token:
                    list_params["ContinuationToken"] = continuation_token

                with s3_operation("list_objects_v2"):
                    response = await s3.list_objects_v2(**list_params)
                object_keys.extend(obj["Key"] for obj in response.get("Contents", []))

                if not response.get("IsTruncated"):
                    break
                continuation_token = response.get("NextContinuationToken")

        return object_keys

    async def delete_objects(self, keys: list[str]) -> int:
        """Delete multiple objects from S3 and return deleted count."""
        if not keys:
            return 0

        deleted_count = 0
        async with self._get_s3_client() as s3:
            for i in range(0, len(keys), 1000):
                batch = keys[i : i + 1000]
                delete_request = {"Objects": [{"Key": key} for key in batch]}
                with s3_operation("delete_objects"):
                    response = await s3.delete_objects(Bucket=self.settings.bucket, Delete=delete_request)
                    errors = response.get("Errors") or []
                    if errors:
                        logger.error("Partial delete errors from S3: %s", errors)
                        raise RuntimeError(f"S3 partial delete errors: {errors}")
                deleted_count += len(response.get("Deleted") or [])

        return deleted_count

    def generate_presigned_put(
        self,
        object_key: str,
        content_type: str,
        content_length: int,
        expires_in: int = 900,  # 15 minutes
    ) -> dict[str, str | dict[str, str]]:
        """Generate presigned PUT data for direct S3 upload with enforced headers.

        Args:
            object_key: S3 key where file will be stored
            content_type: MIME type (e.g., 'image/jpeg')
            content_length: Exact file size in bytes
            expires_in: URL expiration in seconds (default: 15 minutes)

        Returns:
            Dict with 'url' and 'headers' describing the signed request

        Raises:
            Exception: If URL generation fails
        """
        try:
            tagging = "upload-status=pending"

            params = {
                "Bucket": self.settings.bucket,
                "Key": object_key,
                "ContentType": content_type,
                "ContentLength": content_length,
                "Tagging": tagging,
            }

            with s3_operation("presign_put"):
                url = self._get_presign_client().generate_presigned_url(
                    "put_object",
                    Params=params,
                    ExpiresIn=expires_in,
                    HttpMethod="PUT",
                )

            headers = {
                "Content-Type": content_type,
                "x-amz-tagging": tagging,
                "Content-Length": str(content_length),
            }

            logger.debug("Generated presigned PUT for: %s", object_key)
            return {"url": str(url), "headers": headers}
        except ClientError as e:
            logger.error("Failed to generate presigned PUT for %s: %s", object_key, e)
            raise

    async def put_object_tagging(self, key: str, tags: dict[str, str]) -> None:
        """Update object tags in S3

        Args:
            key: S3 object key
            tags: Dictionary of tag key-value pairs

        Raises:
            Exception: If tagging update fails
        """
        try:
            # Convert tags dict to S3 TagSet format
            tag_set = [{"Key": k, "Value": v} for k, v in tags.items()]

            async with self._operation("put_object_tagging") as s3:
                await s3.put_object_tagging(
                    Bucket=self.settings.bucket,
                    Key=key,
                    Tagging={"TagSet": tag_set},
                )
            logger.debug("Updated tags for: %s", key)
        except Exception as e:
            logger.error("Failed to update tags for %s: %s", key, e)
            raise

    async def delete_object_tagging(self, key: str) -> None:
        """Remove all tags from S3 object

        Args:
            key: S3 object key

        Raises:
            Exception: If tagging deletion fails
        """
        try:
            async with self._operation("delete_object_tagging") as s3:
                await s3.delete_object_tagging(
                    Bucket=self.settings.bucket,
                    Key=key,
                )
            logger.debug("Deleted tags for: %s", key)
        except Exception as e:
            logger.error("Failed to delete tags for %s: %s", key, e)
            raise

    async def get_object_tagging(self, key: str) -> dict[str, str]:
        """Get tags from S3 object

        Args:
            key: S3 object key

        Returns:
            Dictionary of tag key-value pairs

        Raises:
            Exception: If getting tags fails
        """
        try:
            async with self._operation("get_object_tagging") as s3:
                response = await s3.get_object_tagging(
                    Bucket=self.settings.bucket,
                    Key=key,
                )
            # Convert TagSet to dict
            tags = {tag["Key"]: tag["Value"] for tag in response.get("TagSet", [])}
            logger.debug("Got tags for %s: %s", key, tags)
            return tags
        except Exception as e:
            logger.error("Failed to get tags for %s: %s", key, e)
            raise

    async def copy_object_with_new_tags(self, key: str, new_tags: dict[str, str]) -> None:
        """Copy object to itself with new tags (workaround for immutable tags)

        Args:
            key: S3 object key
            new_tags: New tags to apply

        Raises:
            Exception: If copy fails
        """
        try:
            async with self._operation("copy_object") as s3:
                # Convert tags to URL-encoded format
                tag_string = "&".join(f"{k}={v}" for k, v in new_tags.items())

                # Copy object to itself with new tags
                await s3.copy_object(
                    Bucket=self.settings.bucket,
                    Key=key,
                    CopySource={"Bucket": self.settings.bucket, "Key": key},
                    Tagging=tag_string,
                    TaggingDirective="REPLACE",
                    MetadataDirective="COPY",
                )
            logger.info("Copied object with new tags for: %s -> %s", key, new_tags)
        except Exception as e:
            logger.error("Failed to copy object with new tags for %s: %s", key, e)
            raise

    async def get_object(self, key: str) -> dict:
        """Get an object from S3.

        Args:
            key: S3 object key

        Returns:
            S3 get_object response dict

        Raises:
            Exception: If get fails
        """
        try:
            async with self._operation("get_object") as s3:
                response = await s3.get_object(Bucket=self.settings.bucket, Key=key)
            logger.info("Successfully got object: %s", key)
            return cast(dict[str, Any], response)
        except Exception as e:
            logger.error("Failed to get object %s: %s", key, e)
            raise

    # ── Multipart upload support ──────────────────────────────────────────

    async def create_multipart_upload(self, object_key: str, content_type: str) -> str:
        """Create a new multipart upload and return its UploadId.

        Args:
            object_key: S3 object key
            content_type: Content-Type for the object (e.g. 'video/mp4')

        Returns:
            The S3 UploadId string

        Raises:
            RuntimeError: If S3 call fails
        """
        try:
            async with self._operation("create_multipart_upload") as s3:
                response = await s3.create_multipart_upload(
                    Bucket=self.settings.bucket,
                    Key=object_key,
                    ContentType=content_type,
                )
                upload_id = response["UploadId"]
            logger.info("Created multipart upload: key=%s, upload_id=%s", object_key, upload_id)
            return cast(str, upload_id)
        except Exception as e:
            logger.error("Failed to create multipart upload for %s: %s", object_key, e)
            raise RuntimeError(f"Failed to create multipart upload for {object_key}") from e

    def generate_presigned_upload_part(
        self,
        object_key: str,
        upload_id: str,
        part_number: int,
        part_size: int,
        expires_in: int = 900,
    ) -> str:
        """Generate a presigned URL for uploading a single part.

        Args:
            object_key: S3 object key
            upload_id: The multipart upload ID
            part_number: 1-based part number
            part_size: Size of this part in bytes
            expires_in: URL lifetime in seconds (default 15 minutes)

        Returns:
            Presigned URL string

        Raises:
            RuntimeError: If URL generation fails
        """
        try:
            with s3_operation("presign_upload_part"):
                url = self._get_presign_client().generate_presigned_url(
                    "upload_part",
                    Params={
                        "Bucket": self.settings.bucket,
                        "Key": object_key,
                        "UploadId": upload_id,
                        "PartNumber": part_number,
                        "ContentLength": part_size,
                    },
                    ExpiresIn=expires_in,
                )
            logger.debug(
                "Generated presigned upload_part URL: key=%s, upload_id=%s, part=%s",
                object_key,
                upload_id,
                part_number,
            )
            return str(url)
        except Exception as e:
            logger.error(
                "Failed to generate presigned upload_part URL for %s part %s: %s",
                object_key,
                part_number,
                e,
            )
            raise RuntimeError(f"Failed to generate presigned upload_part URL for {object_key} part {part_number}") from e

    def _generate_presigned_upload_parts_sync(
        self,
        object_key: str,
        upload_id: str,
        part_sizes: list[int],
        expires_in: int = 900,
    ) -> list[str]:
        """Generate presigned upload_part URLs for all parts in one sync batch.

        Runs on a worker thread via generate_presigned_upload_parts().
        Returns list of presigned URLs in part-number order.
        Raises RuntimeError if any part URL generation fails.
        """
        urls: list[str] = []
        for part_number, part_size in enumerate(part_sizes, start=1):
            urls.append(
                self.generate_presigned_upload_part(
                    object_key=object_key,
                    upload_id=upload_id,
                    part_number=part_number,
                    part_size=part_size,
                    expires_in=expires_in,
                )
            )
        return urls

    async def generate_presigned_upload_parts(
        self,
        object_key: str,
        upload_id: str,
        part_sizes: list[int],
        expires_in: int = 900,
    ) -> list[str]:
        """Offload part URL signing to a thread to avoid blocking the async event loop.

        Matches the batching pattern used by generate_presigned_urls_batch().
        """
        if not part_sizes:
            return []
        return await asyncio.to_thread(
            self._generate_presigned_upload_parts_sync,
            object_key,
            upload_id,
            part_sizes,
            expires_in,
        )

    async def complete_multipart_upload(self, object_key: str, upload_id: str, parts: list[dict[str, Any]]) -> dict[str, Any]:
        """Complete a multipart upload by assembling uploaded parts.

        Args:
            object_key: S3 object key
            upload_id: The multipart upload ID
            parts: List of dicts with 'ETag' and 'PartNumber' keys

        Returns:
            S3 complete_multipart_upload response dict

        Raises:
            RuntimeError: If S3 call fails
        """
        try:
            async with self._operation("complete_multipart_upload") as s3:
                response = await s3.complete_multipart_upload(
                    Bucket=self.settings.bucket,
                    Key=object_key,
                    UploadId=upload_id,
                    MultipartUpload={"Parts": parts},
                )
            logger.info("Completed multipart upload: key=%s, upload_id=%s", object_key, upload_id)
            return cast(dict[str, Any], response)
        except Exception as e:
            logger.error(
                "Failed to complete multipart upload for %s (upload_id=%s): %s",
                object_key,
                upload_id,
                e,
            )
            raise RuntimeError(f"Failed to complete multipart upload for {object_key}") from e

    async def abort_multipart_upload(self, object_key: str, upload_id: str) -> None:
        """Abort a multipart upload, discarding all uploaded parts.

        Args:
            object_key: S3 object key
            upload_id: The multipart upload ID

        Raises:
            RuntimeError: If S3 call fails
        """
        try:
            async with self._operation("abort_multipart_upload") as s3:
                await s3.abort_multipart_upload(
                    Bucket=self.settings.bucket,
                    Key=object_key,
                    UploadId=upload_id,
                )
            logger.info("Aborted multipart upload: key=%s, upload_id=%s", object_key, upload_id)
        except Exception as e:
            logger.error(
                "Failed to abort multipart upload for %s (upload_id=%s): %s",
                object_key,
                upload_id,
                e,
            )
            raise RuntimeError(f"Failed to abort multipart upload for {object_key}") from e

    async def list_multipart_uploads(self, prefix: str = "") -> list[dict[str, Any]]:
        """List in-progress multipart uploads, optionally filtered by prefix.

        Args:
            prefix: Optional key prefix filter

        Returns:
            List of upload dicts with 'UploadId', 'Key', and 'Initiated' keys

        Raises:
            RuntimeError: If S3 call fails
        """
        try:
            async with self._operation("list_multipart_uploads") as s3:
                uploads: list[dict[str, Any]] = []
                paginator = s3.get_paginator("list_multipart_uploads")
                async for page in paginator.paginate(
                    Bucket=self.settings.bucket,
                    Prefix=prefix,
                ):
                    uploads.extend(
                        {
                            "UploadId": upload["UploadId"],
                            "Key": upload["Key"],
                            "Initiated": upload["Initiated"],
                        }
                        for upload in page.get("Uploads", [])
                    )
            logger.info("Listed %s multipart uploads (prefix=%r)", len(uploads), prefix)
            return uploads
        except Exception as e:
            logger.error("Failed to list multipart uploads (prefix=%r): %s", prefix, e)
            raise RuntimeError("Failed to list multipart uploads") from e
