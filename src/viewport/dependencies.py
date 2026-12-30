"""
Dependency Injection

This module provides FastAPI dependency injection for shared services:
- Repository providers backed by the request-scoped database session
- AsyncS3Client: S3 storage operations
- RedisService: Redis caching infrastructure
- PresignedUrlCacheService: Presigned URL caching business logic

All services are initialized during application startup via the lifespan context manager.
"""

import logging
from collections.abc import AsyncGenerator

from fastapi import Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from viewport.models.db import get_db
from viewport.repositories.appearance_repository import AppearanceRepository
from viewport.repositories.downloads import DownloadRepository
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.project_repository import ProjectRepository
from viewport.repositories.selection_repository import SelectionRepository
from viewport.repositories.sharelink_repository import ShareLinkRepository
from viewport.repositories.user_repository import UserRepository
from viewport.s3_service import AsyncS3Client
from viewport.services.presigned_cache import PresignedUrlCacheService, get_presigned_cache_service
from viewport.services.redis_service import RedisService, get_redis_service
from viewport.services.zip_admission import ZipAdmission

logger = logging.getLogger(__name__)

# Global instance of the S3 client (initialized during app startup)
_s3_client_instance: AsyncS3Client | None = None


def get_appearance_repository(db: AsyncSession = Depends(get_db, scope="function")) -> AppearanceRepository:
    return AppearanceRepository(db)


def get_download_repository(db: AsyncSession = Depends(get_db, scope="function")) -> DownloadRepository:
    return DownloadRepository(db)


async def get_zip_admission(request: Request) -> ZipAdmission:
    admission: ZipAdmission = request.app.state.zip_admission
    return admission


def get_gallery_repository(db: AsyncSession = Depends(get_db, scope="function")) -> GalleryRepository:
    return GalleryRepository(db)


def get_project_repository(db: AsyncSession = Depends(get_db, scope="function")) -> ProjectRepository:
    return ProjectRepository(db)


def get_selection_repository(db: AsyncSession = Depends(get_db, scope="function")) -> SelectionRepository:
    return SelectionRepository(db)


def get_sharelink_repository(db: AsyncSession = Depends(get_db, scope="function")) -> ShareLinkRepository:
    return ShareLinkRepository(db)


def get_user_repository(db: AsyncSession = Depends(get_db, scope="function")) -> UserRepository:
    return UserRepository(db)


async def get_s3_client() -> AsyncGenerator[AsyncS3Client]:
    """Dependency injection function for AsyncS3Client.

    This function is used with FastAPI's Depends() to inject the S3 client
    into route handlers. The client is initialized once during application
    startup via the lifespan context manager.

    Yields:
        AsyncS3Client instance

    Example:
        @app.post("/upload/")
        async def upload(file: UploadFile, s3: AsyncS3Client = Depends(get_s3_client)):
            await s3.upload_fileobj(file.file, f"uploads/{file.filename}")
            return {"status": "ok"}
    """
    global _s3_client_instance
    if _s3_client_instance is None:
        raise RuntimeError("S3 client not initialized. Make sure the application lifespan is properly configured.")
    yield _s3_client_instance


def set_s3_client_instance(client: AsyncS3Client) -> None:
    """Set the global S3 client instance.

    This is called during application startup via the lifespan context manager.

    Args:
        client: The AsyncS3Client instance to use
    """
    global _s3_client_instance
    _s3_client_instance = client
    logger.info("S3 client instance set globally")


def get_s3_client_instance() -> AsyncS3Client:
    """Get the global S3 client instance without using dependency injection.

    This should be used internally by the application, not in route handlers.

    Returns:
        AsyncS3Client instance

    Raises:
        RuntimeError: If the client is not initialized
    """
    global _s3_client_instance
    if _s3_client_instance is None:
        raise RuntimeError("S3 client not initialized. Make sure the application lifespan is properly configured.")
    return _s3_client_instance


async def get_redis() -> AsyncGenerator[RedisService | None]:
    """Dependency injection function for RedisService.

    Yields:
        RedisService instance if available, otherwise None.

    Example:
        @app.get("/cache-status")
        async def cache_status(redis: RedisService | None = Depends(get_redis)):
            return {"available": redis.is_available if redis else False}
    """
    yield get_redis_service()


async def get_presigned_cache() -> AsyncGenerator[PresignedUrlCacheService | None]:
    """Dependency injection function for PresignedUrlCacheService.

    Yields:
        PresignedUrlCacheService instance if available, otherwise None.

    Example:
        @app.get("/photos/{photo_id}/url")
        async def get_photo_url(
            photo_id: int,
            cache: PresignedUrlCacheService | None = Depends(get_presigned_cache)
        ):
            # Use cache service for presigned URL operations
            ...
    """
    yield get_presigned_cache_service()
