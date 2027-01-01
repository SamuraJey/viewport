import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from botocore.exceptions import ClientError
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status
from fastapi.responses import RedirectResponse
from starlette.concurrency import run_in_threadpool

from viewport.auth_utils import get_current_user, get_current_user_for_download
from viewport.background_tasks import delete_photos_batch_task
from viewport.dependencies import get_gallery_repository, get_s3_client, get_user_repository
from viewport.downloads import build_download_estimate, prepare_download_entries
from viewport.filename_utils import build_content_disposition, sanitize_filename, split_name_and_ext, video_extension
from viewport.models.gallery import MediaType, Photo, PhotoUploadStatus
from viewport.models.user import User
from viewport.repositories.gallery_repository import GalleryRepository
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
    PhotoRenameRequest,
    PhotoResponse,
    PhotoRotationRequest,
    PhotoRotationResponse,
    PhotoRotationResult,
    PhotoUploadIntentRequest,
    PresignedUploadData,
)
from viewport.services.upload_dispatch import dispatch_accepted_uploads

MAX_IMAGE_FILE_SIZE = 10 * 1024 * 1024  # 10 MB
MAX_VIDEO_FILE_SIZE = 1500 * 1024 * 1024  # 1500 MB
VIDEO_PART_SIZE = 16 * 1024 * 1024  # 16 MiB
VIDEO_PART_PRESIGN_EXPIRY = 3600  # 1 hour — must cover slow uploads of all parts
IMAGE_PRESIGN_EXPIRY = 900
UPLOAD_LEASE_GRACE = timedelta(minutes=15)
IMAGE_CONTENT_TYPES = {"image/jpeg", "image/jpg", "image/png"}

# Pre-computed content type mapping for faster lookups
CONTENT_TYPE_MAP = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
}

logger = logging.getLogger(__name__)


def _is_video(filename: str, content_type: str) -> bool:
    """Return True if the file appears to be a video based on extension or MIME type."""
    return video_extension(filename) is not None or content_type.lower().startswith("video/")


def _part_count(file_size: int, part_size: int) -> int:
    """Calculate number of parts for a multipart upload."""
    return (file_size + part_size - 1) // part_size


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


@dataclass(frozen=True, slots=True)
class _SignedUpload:
    item: BatchPresignedUploadItem
    valid_until: datetime
    lease_until: datetime

    def for_photo(self, photo: Photo) -> BatchPresignedUploadItem:
        self.item.filename = photo.display_name
        return self.item


def _upload_now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _signed_upload(item: BatchPresignedUploadItem, started: datetime, seconds: int) -> _SignedUpload:
    ttl = timedelta(seconds=seconds)
    return _SignedUpload(item, started + ttl, _upload_now() + ttl + UPLOAD_LEASE_GRACE)


def _presign_image(s3_client: AsyncS3Client, file: PhotoUploadIntentRequest, photo_id: UUID, object_key: str) -> _SignedUpload | None:
    started = _upload_now()
    try:
        data = PresignedUploadData.model_validate(s3_client.generate_presigned_put(
            object_key=object_key, content_type=file.content_type, content_length=file.file_size, expires_in=IMAGE_PRESIGN_EXPIRY,
        ))
    except Exception as exc:
        logger.warning("Failed to generate presigned PUT for %s: %s", object_key, exc)
        return None
    item = BatchPresignedUploadItem(filename=file.filename, file_size=file.file_size, success=True, photo_id=photo_id, presigned_data=data)
    return _signed_upload(item, started, IMAGE_PRESIGN_EXPIRY)


def _rejected_upload(file: PhotoUploadIntentRequest, error: str) -> BatchPresignedUploadItem:
    return BatchPresignedUploadItem(filename=file.filename, file_size=file.file_size, success=False, error=error)


def _matches_upload(file: PhotoUploadIntentRequest, filename: str, file_size: int, content_type: str) -> bool:
    return (file.filename, file.file_size, file.content_type) == (filename, file_size, content_type)


def _replay_upload(file: PhotoUploadIntentRequest, photo: Photo | None, signed: _SignedUpload | None) -> BatchPresignedUploadItem:
    if photo is None or photo.status == PhotoUploadStatus.FAILED:
        return _rejected_upload(file, "Upload intent is no longer available")
    if photo.status != PhotoUploadStatus.PENDING:
        return BatchPresignedUploadItem(filename=photo.display_name, file_size=file.file_size, success=True, accepted=True, photo_id=photo.id)
    if signed is None or signed.valid_until <= _upload_now():
        return _rejected_upload(file, "Failed to generate presigned URL")
    if photo.upload_expires_at is None or signed.lease_until > photo.upload_expires_at:
        photo.upload_expires_at = signed.lease_until
    return signed.for_photo(photo)


async def _abort_unissued_multipart(s3_client: AsyncS3Client, object_key: str, upload_id: str) -> None:
    try:
        await s3_client.abort_multipart_upload(object_key, upload_id)
    except Exception:
        logger.warning("Failed to abort unissued multipart upload for %s", object_key, exc_info=True)


@router.post("/{gallery_id}/photos/batch-presigned", response_model=BatchPresignedUploadsResponse)
async def batch_presigned_uploads(
    gallery_id: UUID,
    request: BatchPresignedUploadsRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    user_repo: UserRepository = Depends(get_user_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchPresignedUploadsResponse:
    if not await repo.get_gallery_by_id_and_owner(gallery_id, current_user.id):
        raise HTTPException(404, "Gallery not found")

    items: dict[int, BatchPresignedUploadItem] = {}
    valid: dict[int, MediaType] = {}
    for index, file in enumerate(request.files):
        if file.content_type in IMAGE_CONTENT_TYPES:
            media_type, maximum = MediaType.IMAGE, MAX_IMAGE_FILE_SIZE
        elif _is_video(file.filename, file.content_type):
            media_type, maximum = MediaType.VIDEO, MAX_VIDEO_FILE_SIZE
        else:
            items[index] = _rejected_upload(file, "Unsupported file type or content type")
            continue
        if file.client_upload_id is not None and media_type != MediaType.IMAGE:
            items[index] = _rejected_upload(file, "Client upload ID is only supported for images")
        elif file.file_size > maximum:
            items[index] = _rejected_upload(file, f"{media_type.value.title()} exceeds maximum size of {maximum // (1024 * 1024)} MB")
        else:
            valid[index] = media_type

    # Only new legacy items can be counted before locking; keyed replays may
    # succeed even at full quota. Never hold a DB connection during video init.
    unkeyed_bytes = sum(request.files[i].file_size for i in valid if request.files[i].client_upload_id is None)
    if unkeyed_bytes > 0 and unkeyed_bytes > current_user.storage_quota - current_user.storage_used - current_user.storage_reserved:
        raise HTTPException(507, "Storage quota exceeded")
    if not valid:
        return BatchPresignedUploadsResponse(items=[items[i] for i in range(len(request.files))])

    keyed: dict[UUID, int] = {}
    repeated: dict[int, int] = {}
    first_by_metadata: dict[tuple[UUID, str, int, str], int] = {}
    for i in tuple(valid):
        file = request.files[i]
        if (key := file.client_upload_id) is None:
            continue
        keyed.setdefault(key, i)
        metadata = (key, file.filename, file.file_size, file.content_type)
        original = first_by_metadata.setdefault(metadata, i)
        if original != i:
            repeated[i] = original
            del valid[i]

    snapshot = await repo.upload_signing_targets(gallery_id, list(keyed))
    filenames = {i: sanitize_filename(request.files[i].filename) for i in valid}
    new_targets: dict[int, tuple[UUID, str]] = {}
    image_targets: dict[int, tuple[UUID, str]] = {}
    for i, kind in valid.items():
        key = request.files[i].client_upload_id
        if key is not None and key in snapshot:
            target = snapshot[key]
        elif key is not None and keyed[key] != i:
            continue
        else:
            photo_id = uuid4()
            target = (photo_id, f"{gallery_id}/{photo_id}{split_name_and_ext(filenames[i])[1].lower()}")
            new_targets[i] = target
        if kind == MediaType.IMAGE and target is not None:
            image_targets[i] = target

    async def sign_images(targets: dict[int, tuple[UUID, str]]) -> dict[int, _SignedUpload | None]:
        if not targets:
            return {}
        return await run_in_threadpool(lambda: {
            i: _presign_image(s3_client, request.files[i], photo_id, object_key) for i, (photo_id, object_key) in targets.items()
        })

    signed = await sign_images(image_targets)
    multipart_uploads: dict[str, str] = {}
    try:
        for i, media_type in valid.items():
            if media_type != MediaType.VIDEO:
                continue
            photo_id, object_key = new_targets[i]
            file = request.files[i]
            try:
                upload_id = await s3_client.create_multipart_upload(object_key, file.content_type)
            except Exception:
                logger.warning("Failed to initiate multipart upload for %s", object_key, exc_info=True)
                items[i] = _rejected_upload(file, "Failed to initiate multipart upload")
                continue
            multipart_uploads[object_key] = upload_id
            part_sizes = [min(VIDEO_PART_SIZE, file.file_size - part * VIDEO_PART_SIZE) for part in range(_part_count(file.file_size, VIDEO_PART_SIZE))]
            try:
                started = _upload_now()
                urls = await s3_client.generate_presigned_upload_parts(object_key=object_key, upload_id=upload_id, part_sizes=part_sizes, expires_in=VIDEO_PART_PRESIGN_EXPIRY)
            except Exception:
                logger.warning("Failed to sign multipart upload for %s", object_key, exc_info=True)
                await _abort_unissued_multipart(s3_client, object_key, upload_id)
                del multipart_uploads[object_key]
                items[i] = _rejected_upload(file, "Failed to generate presigned part URLs")
                continue
            item = BatchPresignedUploadItem(
                filename=filenames[i], file_size=file.file_size, success=True, photo_id=photo_id, upload_mode="multipart",
                upload_id=upload_id, part_size=VIDEO_PART_SIZE, presigned_urls=urls, expected_total_size=file.file_size,
            )
            signed[i] = _signed_upload(item, started, VIDEO_PART_PRESIGN_EXPIRY)

        collisions: dict[int, tuple[UUID, str]] = {}
        async with repo.db.begin():
            if not await repo.lock_upload_gallery(gallery_id, current_user.id):
                raise HTTPException(404, "Gallery not found")
            intents = await repo.get_upload_intents(gallery_id, list(keyed))
            now = _upload_now()
            claimed = await repo.claim_upload_intents(gallery_id, {
                key: request.files[i] for key, i in keyed.items()
                if key not in intents and (upload := signed.get(i)) is not None and upload.valid_until > now
            })
            # A competing insert can win only after the first read. Fetch just
            # those keys again, without locking any established intent rows.
            missing = [key for key in keyed if key not in intents and key not in claimed]
            intents.update(await repo.get_upload_intents(gallery_id, missing))
            existing = await repo.lock_upload_photos(gallery_id, [intent.photo_id for intent in intents.values() if intent.photo_id is not None])
            new_indices: list[int] = []
            for i in valid:
                file = request.files[i]
                key = file.client_upload_id
                upload = signed.get(i)
                intent = intents.get(key) if key is not None else None
                if intent is not None:
                    if not _matches_upload(file, intent.filename, intent.file_size, intent.content_type):
                        items[i] = _rejected_upload(file, "Upload intent metadata does not match")
                        continue
                    photo = existing.get(intent.photo_id) if intent.photo_id is not None else None
                    if photo is not None and photo.status == PhotoUploadStatus.PENDING and image_targets.get(i) != (photo.id, photo.object_key):
                        collisions[i] = (photo.id, photo.object_key)
                    else:
                        items[i] = _replay_upload(file, photo, upload)
                elif key is not None and keyed[key] != i:
                    items[i] = _rejected_upload(file, "Upload intent metadata does not match")
                elif upload is not None and upload.valid_until > now and (key is None or key in claimed):
                    new_indices.append(i)
                elif i not in items:
                    items[i] = _rejected_upload(file, "Failed to generate presigned URL")

            if new_indices:
                if not await user_repo.reserve_storage(current_user.id, sum(request.files[i].file_size for i in new_indices)):
                    raise HTTPException(507, "Storage quota exceeded")
                photos = await repo.create_photos_batch([
                    {
                        "id": new_targets[i][0], "gallery_id": gallery_id, "object_key": new_targets[i][1], "thumbnail_object_key": new_targets[i][1],
                        "display_name": filenames[i], "file_size": request.files[i].file_size, "status": PhotoUploadStatus.PENDING,
                        "media_type": valid[i].value, "source_content_type": request.files[i].content_type,
                        "multipart_upload_id": upload.item.upload_id, "upload_expires_at": upload.lease_until,
                    }
                    for i in new_indices if (upload := signed[i]) is not None
                ])
                by_id = {photo.id: photo for photo in photos}
                for i in new_indices:
                    photo = by_id[new_targets[i][0]]
                    upload = signed[i]
                    assert upload is not None
                    items[i] = upload.for_photo(photo)
                    key = request.files[i].client_upload_id
                    if key is not None:
                        claimed[key].photo_id = photo.id
        # An unused multipart upload never belongs to a committed photo row.
        for i in new_indices:
            multipart_uploads.pop(new_targets[i][1], None)
        for object_key, upload_id in multipart_uploads.items():
            await _abort_unissued_multipart(s3_client, object_key, upload_id)
        multipart_uploads.clear()

        if collisions:
            signed.update(await sign_images(collisions))
            async with repo.db.begin():
                if await repo.lock_upload_gallery(gallery_id, current_user.id):
                    winning = await repo.lock_upload_photos(gallery_id, [photo_id for photo_id, _ in collisions.values()])
                else:
                    winning = {}
                # The winning key cannot be rebound, even if its photo disappears.
                for i, (photo_id, _) in collisions.items():
                    items[i] = _replay_upload(request.files[i], winning.get(photo_id), signed[i])
    except BaseException:
        for object_key, upload_id in multipart_uploads.items():
            await _abort_unissued_multipart(s3_client, object_key, upload_id)
        raise

    for i, upload in signed.items():
        if upload is not None and items[i] is upload.item:
            items[i].expires_in = max(0, int((upload.valid_until - _upload_now()).total_seconds()))
    for i, original in repeated.items():
        items[i] = items[original]

    return BatchPresignedUploadsResponse(items=[items[i] for i in range(len(request.files))])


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
            elif photo.media_type == MediaType.VIDEO:
                if photo.status == PhotoUploadStatus.PENDING:
                    photo.status = PhotoUploadStatus.FAILED
                    bytes_to_release += photo.file_size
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


@router.post("/{gallery_id}/photos/{photo_id}/multipart/complete", response_model=BatchConfirmUploadResponse)
async def complete_multipart_upload(
    gallery_id: UUID,
    photo_id: UUID,
    request: CompleteMultipartUploadRequest,
    background_tasks: BackgroundTasks,
    repo: GalleryRepository = Depends(get_gallery_repository),
    user_repo: UserRepository = Depends(get_user_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchConfirmUploadResponse:
    """Complete once and record video processing in the same transaction as quota."""
    owner_id = current_user.id
    await repo.db.commit()
    async with repo.db.begin():
        if not await repo.lock_upload_gallery(gallery_id, owner_id):
            raise HTTPException(404, "Gallery not found")
        photo = (await repo.lock_upload_photos(gallery_id, [photo_id])).get(photo_id)
        if photo is None:
            raise HTTPException(404, "Photo not found")
        if photo.media_type != MediaType.VIDEO:
            raise HTTPException(400, "Multipart complete is only applicable to video uploads")
        if photo.status in (PhotoUploadStatus.PROCESSING, PhotoUploadStatus.SUCCESSFUL):
            if photo.upload_dispatch_at is not None:
                background_tasks.add_task(dispatch_accepted_uploads, (photo_id,))
            return BatchConfirmUploadResponse(confirmed_count=1, failed_count=0)
        if photo.status != PhotoUploadStatus.PENDING:
            raise HTTPException(409, "Photo is not in pending state")
        if photo.multipart_upload_id != request.upload_id:
            raise HTTPException(400, "Upload ID mismatch")
        try:
            await s3_client.complete_multipart_upload(photo.object_key, request.upload_id, request.parts)
        except Exception as exc:
            # The storage completion may have succeeded before a previous response or DB commit was lost.
            if not _multipart_missing(exc) or not await _completed_multipart_exists(s3_client, photo):
                logger.warning("Failed to complete multipart upload for %s", photo.object_key, exc_info=True)
                raise HTTPException(502, "Failed to complete multipart upload on S3") from exc
        photo.status = PhotoUploadStatus.PROCESSING
        photo.multipart_upload_id = None
        photo.upload_dispatch_at = datetime.now(UTC).replace(tzinfo=None)
        await user_repo.finalize_reserved_storage(owner_id, photo.file_size, commit=False)
    background_tasks.add_task(dispatch_accepted_uploads, (photo_id,))
    return BatchConfirmUploadResponse(confirmed_count=1, failed_count=0)


def _multipart_missing(exc: Exception) -> bool:
    error = exc if isinstance(exc, ClientError) else exc.__cause__
    return isinstance(error, ClientError) and error.response["Error"]["Code"] == "NoSuchUpload"


async def _completed_multipart_exists(s3_client: AsyncS3Client, photo: Photo) -> bool:
    try:
        metadata = await s3_client.head_object(photo.object_key)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound"}:
            return False
        raise HTTPException(502, "Failed to verify completed multipart upload") from exc
    return metadata.get("ContentLength") == photo.file_size


@router.post("/{gallery_id}/photos/{photo_id}/multipart/abort", response_model=BatchConfirmUploadResponse)
async def abort_multipart_upload(
    gallery_id: UUID,
    photo_id: UUID,
    request: AbortMultipartUploadRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    user_repo: UserRepository = Depends(get_user_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> BatchConfirmUploadResponse:
    """Serialize abort against completion and release a reservation at most once."""
    owner_id = current_user.id
    await repo.db.commit()
    async with repo.db.begin():
        if not await repo.lock_upload_gallery(gallery_id, owner_id):
            raise HTTPException(404, "Gallery not found")
        photo = (await repo.lock_upload_photos(gallery_id, [photo_id])).get(photo_id)
        if photo is None:
            raise HTTPException(404, "Photo not found")
        if photo.status != PhotoUploadStatus.PENDING:
            raise HTTPException(409, "Photo is not in pending state")
        if photo.multipart_upload_id != request.upload_id:
            raise HTTPException(400, "Upload ID mismatch")
        try:
            await s3_client.abort_multipart_upload(photo.object_key, request.upload_id)
        except Exception as exc:
            if not _multipart_missing(exc):
                logger.warning("Failed to abort multipart upload for %s", photo.object_key, exc_info=True)
                raise HTTPException(502, "Failed to abort multipart upload on S3") from exc
            if await _completed_multipart_exists(s3_client, photo):
                raise HTTPException(409, "Multipart upload was already completed on S3") from exc
        await user_repo.release_reserved_storage(owner_id, photo.file_size, commit=False)
        await repo.db.delete(photo)

    return BatchConfirmUploadResponse(confirmed_count=1, failed_count=0)
