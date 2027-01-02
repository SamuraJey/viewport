import logging
from datetime import UTC, datetime
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status
from fastapi.responses import RedirectResponse
from starlette.concurrency import run_in_threadpool

from viewport.auth_utils import get_current_user, get_current_user_for_download
from viewport.background_tasks import delete_photos_batch_task
from viewport.dependencies import get_gallery_repository, get_s3_client, get_user_repository
from viewport.downloads import build_download_estimate, prepare_download_entries
from viewport.filename_utils import build_content_disposition
from viewport.models.gallery import MediaType, Photo, PhotoUploadStatus
from viewport.models.user import User
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.multipart_repository import VIDEO_PART_SIZE, MultipartRepository, multipart_busy
from viewport.repositories.upload_repository import issue_uploads
from viewport.repositories.user_repository import UserRepository
from viewport.rotation_tasks import rotate_photo_task
from viewport.s3_service import AsyncS3Client
from viewport.schemas.download import DownloadEstimateResponse, DownloadQuality
from viewport.schemas.photo import (
    AbortMultipartUploadRequest,
    BatchConfirmUploadRequest,
    BatchConfirmUploadResponse,
    BatchDeletePhotosRequest,
    BatchDeletePhotosResponse,
    BatchPresignedUploadItem,
    BatchPresignedUploadsRequest,
    BatchPresignedUploadsResponse,
    CompleteMultipartUploadRequest,
    ConfirmPhotoUploadResult,
    GalleryPhotoResponse,
    MultipartStatusResponse,
    PhotoRenameRequest,
    PhotoResponse,
    PhotoRotationRequest,
    PhotoRotationResponse,
    PhotoRotationResult,
    ResumeMultipartUploadRequest,
)
from viewport.services.upload_dispatch import dispatch_accepted_uploads

# Pre-computed content type mapping for faster lookups
CONTENT_TYPE_MAP = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
}

logger = logging.getLogger(__name__)


router = APIRouter(prefix="/galleries", tags=["photos"])


@router.patch("/{gallery_id}/photos/rotation", response_model=PhotoRotationResponse)
async def rotate_photos(
    gallery_id: UUID,
    request: PhotoRotationRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> PhotoRotationResponse:
    try:
        results = await repo.request_photo_rotations(gallery_id, current_user.id, request)
    except ValueError:
        raise HTTPException(status_code=404, detail="Gallery not found") from None
    for photo_id, photo, error in results:
        if photo is not None and error is None:
            try:
                await run_in_threadpool(rotate_photo_task.delay, str(photo_id), photo.rotation_revision)
            except Exception:
                logger.warning("Rotation queued for reconciliation: %s", photo_id, exc_info=True)
    responses = await GalleryPhotoResponse.from_db_photos_batch([photo for _, photo, _ in results if photo is not None], s3_client)
    by_id = {photo.id: photo for photo in responses}
    return PhotoRotationResponse(
        results=[PhotoRotationResult(photo_id=photo_id, photo=by_id.get(photo_id), error=error) for photo_id, _, error in results],
        pending_rotation_count=await repo.pending_rotation_count(gallery_id),
    )


@router.get("/{gallery_id}/photos/rotation", response_model=PhotoRotationResponse)
async def get_rotation_status(
    gallery_id: UUID,
    photo_ids: list[UUID] = Query(default=[], max_length=500),
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> PhotoRotationResponse:
    if not await repo.get_gallery_by_id_and_owner(gallery_id, current_user.id):
        raise HTTPException(status_code=404, detail="Gallery not found")
    photos = await repo.get_photos_by_ids_and_gallery(gallery_id, photo_ids) if photo_ids else []
    responses = await GalleryPhotoResponse.from_db_photos_batch(photos, s3_client)
    by_id = {photo.id: photo for photo in responses}
    return PhotoRotationResponse(
        results=[PhotoRotationResult(photo_id=photo_id, photo=by_id.get(photo_id), error=None if photo_id in by_id else "not_found") for photo_id in dict.fromkeys(photo_ids)],
        pending_rotation_count=await repo.pending_rotation_count(gallery_id),
    )


async def _invalidate_presigned_cache_safely(
    s3_client: AsyncS3Client,
    object_keys: list[str],
    operation: str,
) -> None:
    if not object_keys:
        return

    try:
        await s3_client.clear_presigned_cache_for_object_keys(object_keys)
    except Exception as exc:
        logger.warning(
            "Presigned URL cache invalidation skipped during %s: %s",
            operation,
            exc,
        )


def get_content_type_from_filename(filename: str | None) -> str:
    """Fast content type determination using pre-computed mapping"""
    if not filename:
        return "image/jpeg"

    # Extract extension efficiently
    if "." in filename:
        ext = "." + filename.rsplit(".", 1)[1].lower()
        return CONTENT_TYPE_MAP.get(ext, "image/jpeg")

    return "image/jpeg"


async def _load_single_download_photo(gallery_id: UUID, photo_id: UUID, *, repo: GalleryRepository, owner_id: UUID) -> Photo:
    if not await repo.get_gallery_by_id_and_owner(gallery_id, owner_id):
        raise HTTPException(status_code=404, detail="Gallery not found")
    photo = await repo.get_photo_by_id_and_gallery(photo_id, gallery_id)
    if not photo or photo.status != PhotoUploadStatus.SUCCESSFUL:
        raise HTTPException(status_code=404, detail="Photo not found")
    return photo


@router.get("/{gallery_id}/photos/{photo_id}/download/estimate", response_model=DownloadEstimateResponse)
async def estimate_photo_download(
    gallery_id: UUID,
    photo_id: UUID,
    include_videos: bool = True,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
) -> DownloadEstimateResponse:
    photo = await _load_single_download_photo(gallery_id, photo_id, repo=repo, owner_id=current_user.id)
    return build_download_estimate([photo], include_videos=include_videos, block_pending_rotations=True)


@router.post("/{gallery_id}/photos/{photo_id}/download")
async def download_photo(
    gallery_id: UUID,
    photo_id: UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user_for_download),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> RedirectResponse:
    """Redirect an authenticated browser download to an attachment presigned URL.

    Single-photo downloads are intentionally browser-managed instead of
    fetched through JavaScript. Fetching the S3 presigned URL requires the
    storage service to expose CORS headers, while a top-level browser download
    can follow a signed redirect without CORS.
    """
    photo = await _load_single_download_photo(gallery_id, photo_id, repo=repo, owner_id=current_user.id)
    entry = prepare_download_entries([photo], quality=quality, include_videos=True, block_pending_rotations=True)[0]
    download_url = await s3_client.generate_presigned_url_async(
        entry.object_key,
        expires_in=7200,
        response_content_disposition=build_content_disposition(
            entry.filename,
            disposition_type="attachment",
        ),
    )
    return RedirectResponse(download_url, status_code=status.HTTP_303_SEE_OTHER)


@router.post("/{gallery_id}/photos/batch-presigned", response_model=BatchPresignedUploadsResponse)
async def batch_presigned_uploads(
    gallery_id: UUID,
    request: BatchPresignedUploadsRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    user_repo: UserRepository = Depends(get_user_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchPresignedUploadsResponse:
    return await issue_uploads(gallery_id, request, repo, user_repo, current_user, s3_client)


@router.post("/{gallery_id}/photos/batch-confirm", response_model=BatchConfirmUploadResponse)
async def batch_confirm_uploads(
    gallery_id: UUID,
    request: BatchConfirmUploadRequest,
    background_tasks: BackgroundTasks,
    repo: GalleryRepository = Depends(get_gallery_repository),
    user_repo: UserRepository = Depends(get_user_repository),
    current_user: User = Depends(get_current_user),
) -> BatchConfirmUploadResponse:
    """Accept image transfers and record durable processing work before responding."""
    results: list[ConfirmPhotoUploadResult] = []
    decisions: dict[UUID, ConfirmPhotoUploadResult] = {}
    dispatch_ids: list[UUID] = []
    bytes_to_finalize = bytes_to_release = 0
    # Authentication may already have started the shared request transaction.
    try:
        if not await repo.lock_upload_gallery(gallery_id, current_user.id):
            raise HTTPException(403, "Access denied")
        photos = await repo.lock_upload_photos(gallery_id, [item.photo_id for item in request.items])
        for item in request.items:
            if item.photo_id in decisions:
                results.append(decisions[item.photo_id])
                continue
            photo = photos.get(item.photo_id)
            error = None
            if photo is None:
                error = "not_found"
            elif photo.multipart_operation == "cleaning":
                error = "upload_failed"
            elif photo.media_type == MediaType.VIDEO:
                if photo.status == PhotoUploadStatus.PENDING and not multipart_busy(photo):
                    photo.status = PhotoUploadStatus.FAILED
                    bytes_to_release += photo.file_size
                    await MultipartRepository.queue_abandoned(repo.db, photo)
                error = "multipart_required"
            elif photo.status == PhotoUploadStatus.FAILED:
                error = "upload_failed"
            elif photo.status == PhotoUploadStatus.PENDING:
                if item.success:
                    photo.status = PhotoUploadStatus.PROCESSING
                    photo.upload_dispatch_at = datetime.now(UTC).replace(tzinfo=None)
                    bytes_to_finalize += photo.file_size
                else:
                    photo.status = PhotoUploadStatus.FAILED
                    bytes_to_release += photo.file_size
                    error = "upload_failed"
            result = ConfirmPhotoUploadResult(photo_id=item.photo_id, success=error is None, error=error)
            decisions[item.photo_id] = result
            results.append(result)
            if error is None and photo is not None and photo.upload_dispatch_at is not None:
                dispatch_ids.append(photo.id)
        await user_repo.finalize_and_release_reserved_storage(current_user.id, bytes_to_finalize, bytes_to_release, commit=False)
        await repo.db.commit()
    except Exception:
        await repo.db.rollback()
        raise

    if dispatch_ids:
        background_tasks.add_task(dispatch_accepted_uploads, tuple(dispatch_ids))
    confirmed = sum(result.success for result in results)
    return BatchConfirmUploadResponse(items=results, confirmed_count=confirmed, failed_count=len(results) - confirmed)


# DELETE /galleries/{gallery_id}/photos - Delete photos in batch (enqueue background tasks)
@router.delete("/{gallery_id}/photos", response_model=BatchDeletePhotosResponse)
async def delete_photos(
    gallery_id: UUID,
    request: BatchDeletePhotosRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchDeletePhotosResponse:
    """Delete photos and enqueue background tasks for S3 cleanup and DB removal.

    Returns batch result immediately after validation and task enqueue attempts.
    Actual S3 deletion happens asynchronously in a Celery worker per photo.
    """
    # Verify gallery ownership
    gallery = await repo.get_gallery_by_id_and_owner(gallery_id, current_user.id)
    if not gallery:
        raise HTTPException(status_code=404, detail="Gallery not found")

    photos = await repo.get_photos_by_ids_and_gallery(gallery_id, request.photo_ids)
    photo_map = {photo.id: photo for photo in photos}

    existing_photo_ids = [photo_id for photo_id in request.photo_ids if photo_id in photo_map]
    deleted_ids: list[UUID] = list(existing_photo_ids)
    failed_ids: list[UUID] = []

    if existing_photo_ids:
        existing_photo_ids_set = set(existing_photo_ids)
        object_keys = [key for photo in photos if photo.id in existing_photo_ids_set for key in [photo.object_key, photo.thumbnail_object_key, photo.playback_object_key] if key]
        await _invalidate_presigned_cache_safely(s3_client, object_keys, "batch delete")

    if existing_photo_ids:
        try:
            await run_in_threadpool(delete_photos_batch_task.delay, [str(photo_id) for photo_id in existing_photo_ids], str(gallery_id), str(current_user.id))
        except Exception as exc:
            logger.error("Failed to enqueue delete_photos_batch task for gallery %s: %s", gallery_id, exc)
            deleted_ids = []
            failed_ids = list(existing_photo_ids)

    not_found_ids = [photo_id for photo_id in request.photo_ids if photo_id not in photo_map]

    return BatchDeletePhotosResponse(
        requested_count=len(request.photo_ids),
        deleted_ids=deleted_ids,
        not_found_ids=not_found_ids,
        failed_ids=failed_ids,
    )


@router.patch("/{gallery_id}/photos/{photo_id}/rename", response_model=PhotoResponse)
async def rename_photo(
    gallery_id: UUID,
    photo_id: UUID,
    request: PhotoRenameRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> PhotoResponse:
    """Rename a photo in a gallery"""
    # First, verify gallery ownership
    gallery = await repo.get_gallery_by_id_and_owner(gallery_id, current_user.id)
    if not gallery:
        raise HTTPException(status_code=404, detail="Gallery not found")

    # Then, verify photo belongs to that gallery and rename it
    photo = await repo.rename_photo_async(photo_id, gallery_id, current_user.id, request.filename)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    await _invalidate_presigned_cache_safely(s3_client, [photo.object_key], "rename")
    return await PhotoResponse.from_db_photo(photo, s3_client)


@router.get("/{gallery_id}/photos/{photo_id}/multipart/status", response_model=MultipartStatusResponse)
async def multipart_upload_status(
    gallery_id: UUID,
    photo_id: UUID,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> MultipartStatusResponse:
    state = await MultipartRepository(repo, s3_client).status(gallery_id, current_user.id, photo_id)
    return MultipartStatusResponse(status=state)


@router.post("/{gallery_id}/photos/{photo_id}/multipart/resume", response_model=BatchPresignedUploadItem)
async def resume_multipart_upload(
    gallery_id: UUID,
    photo_id: UUID,
    request: ResumeMultipartUploadRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchPresignedUploadItem:
    upload = await MultipartRepository(repo, s3_client).resume(gallery_id, current_user.id, photo_id, request.upload_id)
    return BatchPresignedUploadItem(
        filename=upload.filename,
        file_size=upload.size,
        success=True,
        accepted=upload.urls is None,
        photo_id=upload.photo_id,
        upload_mode="multipart",
        upload_id=upload.upload_id,
        presigned_urls=upload.urls,
        expires_in=upload.expires_in,
        part_size=VIDEO_PART_SIZE if upload.urls is not None else None,
        expected_total_size=upload.size,
    )


@router.post("/{gallery_id}/photos/{photo_id}/multipart/complete", response_model=BatchConfirmUploadResponse)
async def complete_multipart_upload(
    gallery_id: UUID,
    photo_id: UUID,
    request: CompleteMultipartUploadRequest,
    background_tasks: BackgroundTasks,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchConfirmUploadResponse:
    if await MultipartRepository(repo, s3_client).complete(gallery_id, current_user.id, photo_id, request.upload_id, request.parts):
        background_tasks.add_task(dispatch_accepted_uploads, (photo_id,))
    return BatchConfirmUploadResponse(confirmed_count=1, failed_count=0)


@router.post("/{gallery_id}/photos/{photo_id}/multipart/abort", response_model=BatchConfirmUploadResponse)
async def abort_multipart_upload(
    gallery_id: UUID,
    photo_id: UUID,
    request: AbortMultipartUploadRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchConfirmUploadResponse:
    await MultipartRepository(repo, s3_client).abort(gallery_id, current_user.id, photo_id, request.upload_id)
    return BatchConfirmUploadResponse(confirmed_count=1, failed_count=0)
