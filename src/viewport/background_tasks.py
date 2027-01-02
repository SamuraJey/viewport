import contextlib
import io
import json
import logging
import os
import shutil
import subprocess
import tempfile
import time
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, NotRequired, TypedDict, cast

from botocore.exceptions import ClientError, ConnectionClosedError, ConnectTimeoutError, EndpointConnectionError, ReadTimeoutError, SSLError
from celery.exceptions import SoftTimeLimitExceeded
from PIL import Image, UnidentifiedImageError
from sqlalchemy import and_, delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from viewport.auth_metrics import REFRESH_SESSION_CLEANUP_DURATION, REFRESH_SESSION_CLEANUP_ROWS
from viewport.celery_app import celery_app
from viewport.models.account_cleanup import AccountCleanup
from viewport.models.admin_event import AdminEvent
from viewport.models.gallery import Gallery, MediaType, Photo, PhotoUploadStatus
from viewport.models.project import Project
from viewport.models.refresh_token_session import RefreshTokenSession
from viewport.models.user import User
from viewport.photo_rotation import ROTATION_PENDING_STATUSES, get_photo_delivery_key, is_rotation_pending
from viewport.s3_utils import create_thumbnail, create_thumbnail_from_path, generate_playback_object_key, generate_thumbnail_object_key, get_s3_client, get_s3_settings
from viewport.services.redis_service import RedisService
from viewport.task_utils import BatchTaskResult, task_db_session
from viewport.thumbnail_tasks import ThumbnailTaskItem, ThumbnailTaskPayload, chunk_thumbnail_task_payloads, to_thumbnail_task_payloads
from viewport.video_metrics import report_cleanup_failure, report_derivative_sizes, report_original_size, report_processing_error, report_retry, report_transcode_duration

logger = logging.getLogger(__name__)

RETRYABLE_S3_ERROR_CODES = {
    "RequestTimeout",
    "RequestTimeTooSkewed",
    "SlowDown",
    "InternalError",
    "ServiceUnavailable",
    "Throttling",
    "ThrottlingException",
    "TooManyRequestsException",
}

SELECTION_SUBMIT_NOTIFY_KEY_PREFIX = "selection:submit:notify:"
SELECTION_SUBMIT_NOTIFY_TTL_SECONDS = 60 * 60 * 24 * 30
VIDEO_TEMP_DIR = os.environ.get("VIDEO_TEMP_DIR", "/tmp/video_processing")
VIDEO_TEMP_MAX_AGE_SECONDS = 2 * 60 * 60
REFRESH_SESSION_AUDIT_RETENTION_DAYS = 7
REFRESH_SESSION_CLEANUP_BATCH_SIZE = 1_000


class PhotoCleanupBusyError(Exception):
    """A live storage operation still owns this photo."""


class ThumbnailTransientError(Exception):
    """Retryable transient thumbnail processing error."""


class ThumbnailSourceError(Exception):
    """Wrap an S3 failure while streaming an original into local scratch space."""


class ThumbnailScratchError(Exception):
    """Retryable failure while creating or writing local thumbnail scratch data."""


class VideoTransientError(Exception):
    """Retryable transient video processing error."""


class VideoTaskPayload(TypedDict):
    """JSON-serializable wire payload consumed by the video processing Celery task."""

    photo_id: str
    object_key: str
    processing_attempt: NotRequired[str]


def _attempt_key(key: str, attempt: str | None) -> str:
    """Keep an in-flight write from overwriting a newer attempt's immutable asset."""
    if attempt is None:
        return key
    stem, extension = os.path.splitext(key)
    return f"{stem}_{attempt}{extension}"


def _attempt_id(photo: Photo) -> str | None:
    return str(photo.processing_attempt) if photo.processing_attempt is not None else None


def _is_retryable_s3_error(error: Exception) -> bool:
    if isinstance(error, (EndpointConnectionError, ConnectionClosedError, ConnectTimeoutError, ReadTimeoutError, SSLError)):
        return True

    if not isinstance(error, ClientError):
        return False

    error_response = cast(dict[str, Any], getattr(error, "response", {}) or {})
    error_data = cast(dict[str, Any], error_response.get("Error", {}) or {})
    error_code = cast(str, error_data.get("Code", ""))
    status_code = cast(int | None, error_response.get("ResponseMetadata", {}).get("HTTPStatusCode"))
    return error_code in RETRYABLE_S3_ERROR_CODES or status_code in {429, 500, 502, 503, 504}


if TYPE_CHECKING:
    from mypy_boto3_s3.client import S3Client
    from mypy_boto3_s3.type_defs import DeleteTypeDef


def _is_valid_image(image_source: bytes | str | os.PathLike[str]) -> bool:
    """Validate image structure without decoding a full-resolution pixel buffer."""

    source: io.BytesIO | str | os.PathLike[str]
    source = io.BytesIO(image_source) if isinstance(image_source, bytes) else image_source
    try:
        with Image.open(source) as img:
            img.verify()
        return True
    except UnidentifiedImageError:
        return False
    except OSError as error:
        if not isinstance(image_source, bytes) and error.errno is not None:
            raise ThumbnailScratchError from error
        return False


@contextlib.contextmanager
def _stream_s3_object_to_tempfile(s3_client: "S3Client", bucket: str, object_key: str):
    """Stream an S3 body to an anonymous local file and yield its procfs path."""

    try:
        response = s3_client.get_object(Bucket=bucket, Key=object_key)
    except Exception as error:
        raise ThumbnailSourceError from error

    body = response["Body"]
    with contextlib.closing(body), contextlib.ExitStack() as scratch_stack:
        try:
            image_file = scratch_stack.enter_context(tempfile.TemporaryFile())
        except OSError as error:
            raise ThumbnailScratchError from error

        try:
            shutil.copyfileobj(body, image_file, length=1024 * 1024)
            image_file.flush()
            image_file.seek(0)
        except OSError as error:
            raise ThumbnailScratchError from error
        except Exception as error:
            raise ThumbnailSourceError from error
        yield f"/proc/self/fd/{image_file.fileno()}"


def _get_existing_photo_ids(photo_ids: list[str]) -> set[str]:
    """Avoid reprocessing a completed video on late or duplicate delivery."""

    with task_db_session() as db:
        stmt = (
            select(Photo.id)
            .join(Photo.gallery)
            .where(Photo.id.in_(photo_ids), Gallery.is_deleted.is_(False), Photo.status == PhotoUploadStatus.PROCESSING, Photo.multipart_operation.is_distinct_from("cleaning"))
        )
        return {str(row[0]) for row in db.execute(stmt).all()}


def _get_thumbnail_candidate_ids(photo_ids: list[str]) -> set[str]:
    """Return images that still need processing, excluding completed duplicates."""

    missing_metadata = or_(Photo.width.is_(None), Photo.height.is_(None), Photo.thumbnail_object_key == Photo.object_key)
    with task_db_session() as db:
        stmt = (
            select(Photo.id)
            .join(Photo.gallery)
            .where(
                Photo.id.in_(photo_ids),
                Gallery.is_deleted.is_(False),
                Photo.multipart_operation.is_distinct_from("cleaning"),
                Photo.media_type == MediaType.IMAGE.value,
                Photo.rotation_status.not_in(ROTATION_PENDING_STATUSES),
                or_(Photo.status == PhotoUploadStatus.PROCESSING, and_(Photo.status == PhotoUploadStatus.SUCCESSFUL, missing_metadata)),
            )
        )
        return {str(row[0]) for row in db.execute(stmt).all()}


def _decrement_used_for_owner_totals(db, owner_totals: list[tuple[uuid.UUID, int]]) -> None:
    for owner_id, total in sorted(owner_totals):
        db.execute(update(User).where(User.id == owner_id).values(storage_used=func.greatest(User.storage_used - total, 0)))


def _matches_thumbnail_snapshot(photo: Photo, snapshot: dict[str, Any]) -> bool:
    return (
        photo.status == snapshot["expected_status"]
        and photo.multipart_operation != "cleaning"
        and _attempt_id(photo) == snapshot.get("processing_attempt")
        and str(photo.gallery_id) == snapshot["gallery_id"]
        and photo.media_type == MediaType.IMAGE.value
        and photo.rotation_revision == snapshot["rotation_revision"]
        and get_photo_delivery_key(photo) == snapshot["delivery_object_key"]
        and not is_rotation_pending(photo)
    )


def _process_single_photo(
    photo_data: ThumbnailTaskPayload,
    s3_client: "S3Client",
    bucket: str,
    existing_ids: set[str],
    result_tracker: BatchTaskResult,
) -> None:
    """Create both image delivery assets from one streamed source."""

    photo_id = photo_data["photo_id"]
    object_key = photo_data["object_key"]
    snapshot: dict[str, Any] | None = None

    try:
        if photo_id not in existing_ids:
            logger.info("Photo %s no longer needs thumbnail processing, skipping", photo_id)
            result_tracker.add_skipped(photo_id, "Photo deleted or already processed")
            return

        try:
            with task_db_session() as db:
                photo = db.scalar(select(Photo).join(Photo.gallery).where(Photo.id == uuid.UUID(photo_id), Gallery.is_deleted.is_(False)))
                if photo is None or photo.multipart_operation == "cleaning":
                    result_tracker.add_skipped(photo_id, "Photo deleted during processing")
                    return
                if _attempt_id(photo) != photo_data.get("processing_attempt"):
                    result_tracker.add_skipped(photo_id, "Superseded processing attempt")
                    return
                if photo.media_type != MediaType.IMAGE.value or is_rotation_pending(photo):
                    result_tracker.add_skipped(photo_id, "Video or pending rotation")
                    return
                missing_metadata = photo.width is None or photo.height is None or photo.thumbnail_object_key == photo.object_key
                if photo.status != PhotoUploadStatus.PROCESSING and not (photo.status == PhotoUploadStatus.SUCCESSFUL and missing_metadata):
                    result_tracker.add_skipped(photo_id, "Photo already processed")
                    return
                object_key = photo.object_key
                snapshot = {
                    "gallery_id": str(photo.gallery_id),
                    "expected_status": photo.status,
                    "processing_attempt": photo_data.get("processing_attempt"),
                    "delivery_object_key": get_photo_delivery_key(photo),
                    "rotation_revision": photo.rotation_revision,
                }
        except Exception as db_error:
            raise ThumbnailTransientError(f"Retryable DB error loading photo {photo_id}") from db_error

        # Confirm the object tag before processing.
        try:
            s3_client.put_object_tagging(Bucket=bucket, Key=object_key, Tagging={"TagSet": [{"Key": "upload-status", "Value": "confirmed"}]})
        except ClientError as tag_error:
            if _is_retryable_s3_error(tag_error):
                raise ThumbnailTransientError(f"Retryable S3 tag error for {photo_id}") from tag_error
            logger.warning("Failed to update S3 tag for %s: %s", object_key, tag_error)
        except Exception as tag_general_error:
            if _is_retryable_s3_error(tag_general_error):
                raise ThumbnailTransientError(f"Retryable S3 tag error for {photo_id}") from tag_general_error
            logger.warning("Unexpected error updating S3 tag for %s: %s", object_key, tag_general_error)

        # Repairs read the published delivery version, never a stale upload payload.
        try:
            with _stream_s3_object_to_tempfile(s3_client, bucket, snapshot["delivery_object_key"]) as image_path:
                # Keep the historical validation/deletion behavior while avoiding
                # a second full-resolution raster allocation.
                if not _is_valid_image(image_path):
                    logger.warning(
                        "Object %s for photo %s is not a valid image",
                        object_key,
                        photo_id,
                    )

                    if snapshot["expected_status"] == PhotoUploadStatus.SUCCESSFUL:
                        result_tracker.add_error(photo_id, "Invalid image file")
                        return
                    try:
                        with task_db_session() as db_cleanup:
                            gallery = db_cleanup.scalar(select(Gallery).where(Gallery.id == uuid.UUID(snapshot["gallery_id"]), Gallery.is_deleted.is_(False)).with_for_update())
                            photo = db_cleanup.scalar(select(Photo).where(Photo.id == uuid.UUID(photo_id)).with_for_update()) if gallery else None
                            if gallery is None or photo is None or not _matches_thumbnail_snapshot(photo, snapshot):
                                result_tracker.add_skipped(photo_id, "Photo changed during processing")
                                return
                            token = _claim_media_cleanup([photo])
                            db_cleanup.add(AdminEvent(owner_id=gallery.owner_id, target_id=photo.id, action="image_error", before=photo.display_name[:255], after="Invalid image file"))
                        try:
                            s3_client.delete_object(Bucket=bucket, Key=object_key)
                        except Exception as delete_error:
                            if _is_retryable_s3_error(delete_error):
                                raise ThumbnailTransientError(f"Retryable S3 delete error for invalid object {photo_id}") from delete_error
                            error_code = getattr(delete_error, "response", {}).get("Error", {}).get("Code")
                            if error_code != "NoSuchKey":
                                logger.error("Could not delete invalid source %s; retaining photo and quota: %s", object_key, delete_error)
                                return
                        _finish_media_cleanup([uuid.UUID(photo_id)], token)
                    except ThumbnailTransientError:
                        raise
                    except Exception as db_error:
                        raise ThumbnailTransientError(f"Retryable DB cleanup error for invalid image {photo_id}") from db_error

                    result_tracker.add_error(photo_id, "Invalid image file")
                    return
                thumbnail_bytes, width, height = create_thumbnail_from_path(image_path)
        except ThumbnailScratchError as scratch_error:
            raise ThumbnailTransientError(f"Retryable local scratch error for {photo_id}") from scratch_error
        except ThumbnailSourceError as source_error:
            cause = source_error.__cause__
            s3_error = cause if isinstance(cause, Exception) else source_error
            # Safely extract error code from boto3 exceptions
            error_response = cast(dict[str, Any], getattr(s3_error, "response", {}) or {})
            error_code = cast(str, error_response.get("Error", {}).get("Code", ""))

            if error_code == "NoSuchKey":
                logger.warning("File %s not found in S3, marking as failed", object_key)
                result_tracker.add_error(photo_id, "File not found in S3")
                return

            if _is_retryable_s3_error(s3_error):
                raise ThumbnailTransientError(f"Retryable S3 read error for {photo_id}") from s3_error

            logger.error("S3 non-retryable error for photo %s: %s", photo_id, str(s3_error))
            result_tracker.add_error(photo_id, "S3 read failed")
            return

        if snapshot["expected_status"] == PhotoUploadStatus.PROCESSING:
            thumbnail_object_key = _attempt_key(generate_thumbnail_object_key(object_key), snapshot["processing_attempt"])
        else:
            thumbnail_object_key = f"{snapshot['gallery_id']}/{photo_id}_rotations/{snapshot['rotation_revision']}-{uuid.uuid4().hex}/thumbnail.avif"

        # CRITICAL: Check again if photo still exists before uploading thumbnail
        try:
            with task_db_session() as db_check:
                current = db_check.scalar(select(Photo).join(Photo.gallery).where(Photo.id == photo_id, Gallery.is_deleted.is_(False)))
                matches = current is not None and _matches_thumbnail_snapshot(current, snapshot)
        except Exception as db_error:
            del thumbnail_bytes
            raise ThumbnailTransientError(f"Retryable DB error checking photo existence for {photo_id}") from db_error
        if not matches:
            result_tracker.add_skipped(photo_id, "Photo changed or deleted during processing")
            del thumbnail_bytes
            return

        # Upload thumbnail with aggressive caching (immutable content)
        try:
            s3_client.put_object(
                Body=thumbnail_bytes,
                Bucket=bucket,
                Key=thumbnail_object_key,
                ContentType="image/avif",
                CacheControl="public, max-age=31536000, immutable",
            )
            del thumbnail_bytes
        except Exception as upload_error:
            if _is_retryable_s3_error(upload_error):
                raise ThumbnailTransientError(f"Retryable S3 upload error for {photo_id}") from upload_error
            raise

        logger.info("Successfully created thumbnail for photo %s", photo_id)
        result_tracker.add_success(
            photo_id,
            thumbnail_object_key=thumbnail_object_key,
            width=width,
            height=height,
        )

    except ThumbnailTransientError:
        raise
    except Exception as e:
        logger.exception("Failed to create thumbnail for photo %s: %s", photo_id, e)
        result_tracker.add_error(photo_id, "Processing failed", exception=e)
    finally:
        if snapshot is not None and result_tracker.results and result_tracker.results[-1]["photo_id"] == photo_id:
            result_tracker.results[-1].update(snapshot)


def _claim_media_cleanup(photos: Sequence[Photo]) -> uuid.UUID:
    """Fence uploads, recovery and worker writes before deleting any storage."""
    token = uuid.uuid4()
    until = datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=15)
    for photo in photos:
        photo.multipart_operation = "cleaning"
        photo.multipart_operation_token = token
        photo.multipart_operation_until = until
    return token


def _finish_media_cleanup(photo_ids: list[uuid.UUID], token: uuid.UUID, *, expired: bool = False) -> int:
    if not photo_ids:
        return 0
    with task_db_session() as db:
        galleries = select(Gallery.id).where(Gallery.id.in_(select(Photo.gallery_id).where(Photo.id.in_(photo_ids))), Gallery.is_deleted.is_(False))
        db.execute(galleries.order_by(Gallery.id).with_for_update())
        stmt = (
            select(Photo.id, Photo.status, Photo.file_size, Photo.display_name, Gallery.owner_id)
            .join(Photo.gallery)
            .where(Photo.id.in_(photo_ids), Photo.multipart_operation_token == token, Gallery.is_deleted.is_(False))
            .order_by(Photo.id)
            .with_for_update(of=Photo)
        )
        rows = db.execute(stmt).all()
        if not rows:
            return 0
        # Cover FKs must clear before owner quota locks, even on a batch.
        ids = [row.id for row in rows]
        db.execute(select(Project.id).where(Project.cover_photo_id.in_(ids)).order_by(Project.id).with_for_update())
        db.execute(delete(Photo).where(Photo.id.in_(ids)))
        charges: dict[uuid.UUID, tuple[int, int]] = {}
        for row in rows:
            used, reserved = charges.get(row.owner_id, (0, 0))
            if row.status in (PhotoUploadStatus.SUCCESSFUL, PhotoUploadStatus.PROCESSING):
                used += row.file_size
            elif row.status == PhotoUploadStatus.PENDING:
                reserved += row.file_size
                if expired:
                    db.add(AdminEvent(owner_id=row.owner_id, target_id=row.id, action="expired_upload", before=row.display_name[:255], after="Резерв освобождён"))
            charges[row.owner_id] = used, reserved
        for owner_id, (used, reserved) in sorted(charges.items()):
            db.execute(update(User).where(User.id == owner_id).values(storage_used=func.greatest(User.storage_used - used, 0), storage_reserved=func.greatest(User.storage_reserved - reserved, 0)))
        return len(rows)


def _delete_rotation_assets(s3: "S3Client", bucket: str, photo_id: uuid.UUID, gallery_id: uuid.UUID, object_key: str, thumbnail_key: str) -> None:
    # Every orientation revision lives under this exact photo-specific prefix.
    prefix = f"{gallery_id}/{photo_id}_rotations/"
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        for obj in page.get("Contents", []):
            s3.delete_object(Bucket=bucket, Key=obj["Key"])
    # The upload's original thumbnail remains available through older URLs.
    if thumbnail_key.startswith(prefix):
        s3.delete_object(Bucket=bucket, Key=generate_thumbnail_object_key(object_key))


def _abort_upload(s3: "S3Client", bucket: str, key: str, upload_id: str) -> None:
    try:
        s3.abort_multipart_upload(Bucket=bucket, Key=key, UploadId=upload_id)
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") not in {"NoSuchKey", "NoSuchUpload"}:
            raise


def _delete_photo_data_impl(photo_id: str, gallery_id: str, owner_id: str) -> dict:
    """Delete a single photo from S3 and the database."""

    photo_uuid = uuid.UUID(photo_id)
    gallery_uuid = uuid.UUID(gallery_id)
    owner_uuid = uuid.UUID(owner_id)

    with task_db_session() as db:
        gallery = db.scalar(select(Gallery.id).where(Gallery.id == gallery_uuid, Gallery.owner_id == owner_uuid, Gallery.is_deleted.is_(False)).with_for_update())
        photo = db.scalar(select(Photo).where(Photo.id == photo_uuid, Photo.gallery_id == gallery_uuid).with_for_update()) if gallery else None
        if photo is None:
            logger.warning("Photo %s not found in gallery %s", photo_id, gallery_id)
            return {"deleted": False, "reason": "Photo not found"}

        if photo.multipart_operation_until and photo.multipart_operation_until > datetime.now(UTC).replace(tzinfo=None):
            raise PhotoCleanupBusyError
        token = _claim_media_cleanup([photo])
        object_key, thumbnail_object_key, playback_object_key = photo.object_key, photo.thumbnail_object_key, photo.playback_object_key
        publication_object_key, media_type, upload_id = photo.publication_object_key, photo.media_type, photo.multipart_upload_id

    s3_client = get_s3_client()
    bucket = get_s3_settings().bucket
    if upload_id:
        _abort_upload(s3_client, bucket, object_key, upload_id)

    try:
        s3_client.delete_object(Bucket=bucket, Key=object_key)
    except ClientError as error:
        logger.warning("Failed to delete photo object %s: %s", object_key, error)
        if error.response.get("Error", {}).get("Code") != "NoSuchKey":
            report_cleanup_failure(media_type)
            raise

    if thumbnail_object_key and thumbnail_object_key != object_key:
        try:
            s3_client.delete_object(Bucket=bucket, Key=thumbnail_object_key)
        except ClientError as error:
            logger.warning("Failed to delete thumbnail %s: %s", thumbnail_object_key, error)
            if error.response.get("Error", {}).get("Code") != "NoSuchKey":
                report_cleanup_failure("image")
                raise

    if playback_object_key and playback_object_key != object_key:
        try:
            s3_client.delete_object(Bucket=bucket, Key=playback_object_key)
        except ClientError as error:
            logger.warning("Failed to delete playback %s: %s", playback_object_key, error)
            if error.response.get("Error", {}).get("Code") != "NoSuchKey":
                report_cleanup_failure("video")
                raise

    if publication_object_key and publication_object_key != object_key:
        try:
            s3_client.delete_object(Bucket=bucket, Key=publication_object_key)
        except ClientError as error:
            logger.warning("Failed to delete publication image %s: %s", publication_object_key, error)
            if error.response.get("Error", {}).get("Code") != "NoSuchKey":
                report_cleanup_failure("image")
                raise

    if media_type == MediaType.IMAGE.value:
        _delete_rotation_assets(s3_client, bucket, photo_uuid, gallery_uuid, object_key, thumbnail_object_key)

    if not _finish_media_cleanup([photo_uuid], token):
        return {"deleted": False, "reason": "Photo not found"}

    logger.info("Deleted photo %s from gallery %s", photo_id, gallery_id)
    return {"deleted": True}


@celery_app.task(name="delete_photo_data", bind=True, max_retries=3, acks_late=True)
def delete_photo_data_task(self, photo_id: str, gallery_id: str, owner_id: str) -> dict:
    """Delete photo from S3 and hard-delete DB record, update storage quota."""
    try:
        return _delete_photo_data_impl(photo_id, gallery_id, owner_id)
    except PhotoCleanupBusyError as exc:
        raise self.retry(exc=exc, countdown=60) from exc
    except Exception as exc:
        logger.exception("Failed to delete photo %s", photo_id)
        raise self.retry(exc=exc, countdown=10) from exc


@celery_app.task(name="delete_photos_batch", bind=True, acks_late=True, max_retries=3)
def delete_photos_batch_task(self, photo_ids: list[str], gallery_id: str, owner_id: str) -> dict:
    """Delete many photos in a single worker task."""

    deleted_ids: list[str] = []
    failed_ids: list[str] = []
    not_found_ids: list[str] = []
    busy_ids: list[str] = []

    for photo_id in photo_ids:
        try:
            result = _delete_photo_data_impl(photo_id, gallery_id, owner_id)
            if result.get("deleted"):
                deleted_ids.append(photo_id)
            elif result.get("reason") == "Photo not found":
                not_found_ids.append(photo_id)
            else:
                failed_ids.append(photo_id)
        except PhotoCleanupBusyError:
            busy_ids.append(photo_id)
        except Exception:
            logger.exception("Failed to delete photo %s during batch delete", photo_id)
            failed_ids.append(photo_id)

    if busy_ids:
        raise self.retry(args=[busy_ids, gallery_id, owner_id], countdown=60)

    return {
        "deleted_ids": deleted_ids,
        "failed_ids": failed_ids,
        "not_found_ids": not_found_ids,
    }


def _batch_update_photo_results(results: list[dict], result_tracker: BatchTaskResult) -> None:
    """Publish image assets only while their source snapshot is still current."""

    results = [r for r in results if r.get("status") != "skipped"]
    late_keys: list[str] = []

    try:
        with task_db_session() as db:
            gallery_ids = {uuid.UUID(r["gallery_id"]) for r in results}
            galleries = select(Gallery).where(Gallery.id.in_(gallery_ids), Gallery.is_deleted.is_(False)).order_by(Gallery.id).with_for_update(read=True)
            live = {gallery.id: gallery for gallery in db.scalars(galleries)}
            photo_ids = [uuid.UUID(r["photo_id"]) for r in results]
            photos = select(Photo).where(Photo.id.in_(photo_ids), Photo.gallery_id.in_(live)).order_by(Photo.id).with_for_update()
            locked = {photo.id: photo for photo in db.scalars(photos)}
            totals: dict[uuid.UUID, int] = {}
            for result in results:
                gallery = live.get(uuid.UUID(result["gallery_id"]))
                photo = locked.get(uuid.UUID(result["photo_id"]))
                if gallery is None or photo is None or not _matches_thumbnail_snapshot(photo, result):
                    if result["status"] == "success":
                        if gallery is None:
                            late_keys.append(result["thumbnail_object_key"])
                        result_tracker.successful -= 1
                        result_tracker.skipped += 1
                        result.update(status="skipped", message="Photo changed or deleted during processing")
                    continue
                photo.upload_dispatch_at = None
                photo.retry_dispatch_at = None
                if result["status"] == "success":
                    photo.thumbnail_object_key = result["thumbnail_object_key"]
                    photo.width, photo.height = result["width"], result["height"]
                    photo.status = PhotoUploadStatus.SUCCESSFUL
                    photo.processing_error = None
                else:
                    db.add(AdminEvent(owner_id=gallery.owner_id, target_id=photo.id, action="image_error", before=photo.display_name[:255], after=result["message"][:255]))
                    # Repairs never withdraw an already published photo or its quota.
                    if photo.status == PhotoUploadStatus.PROCESSING:
                        photo.status = PhotoUploadStatus.FAILED
                        photo.processing_error = result["message"]
                        totals[gallery.owner_id] = totals.get(gallery.owner_id, 0) + photo.file_size
            _decrement_used_for_owner_totals(db, list(totals.items()))

    except Exception as exc:
        logger.exception("Failed to batch update photo results: %s", exc)
        raise ThumbnailTransientError("Failed to update photo results") from exc

    # A PUT can finish after the first prefix purge. Only delete immediately
    # for a missing gallery: a newer attempt in a live gallery may own the key.
    if late_keys:
        try:
            get_s3_client().delete_objects(Bucket=get_s3_settings().bucket, Delete=cast("DeleteTypeDef", {"Objects": [{"Key": key} for key in late_keys]}))
        except Exception:
            logger.warning("Late thumbnails will be removed by the deferred sweep", exc_info=True)


@celery_app.task(
    name="create_thumbnails_batch",
    bind=True,
    max_retries=5,
    rate_limit="50/s",
    acks_late=True,
    autoretry_for=(ThumbnailTransientError,),
    retry_backoff=True,
    retry_backoff_max=120,
    retry_jitter=True,
)
def create_thumbnails_batch_task(self, photos: list[ThumbnailTaskPayload]) -> dict:
    """Background task to create thumbnails for multiple photos in one batch"""
    logger.info("Starting batch thumbnail creation for %s photos", len(photos))

    s3_client = get_s3_client()
    bucket = get_s3_settings().bucket

    result_tracker = BatchTaskResult(len(photos))

    photo_ids = [p["photo_id"] for p in photos]
    existing_ids = _get_thumbnail_candidate_ids(photo_ids)

    for photo_data in photos:
        _process_single_photo(photo_data, s3_client, bucket, existing_ids, result_tracker)

    if result_tracker.results:
        _batch_update_photo_results(result_tracker.results, result_tracker)

    logger.info("Batch completion: %s success, %s skipped, %s failed", result_tracker.successful, result_tracker.skipped, result_tracker.failed)
    return result_tracker.to_dict()


# --- Video processing ---------------------------------------------------------

MAX_VIDEO_DURATION_SECONDS = 1800


def _ffprobe_streams(filepath: str) -> dict[str, Any]:
    """Run ffprobe and return parsed JSON stream metadata.

    Raises subprocess.CalledProcessError on ffprobe failure.
    """
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_type,codec_name,width,height,duration,r_frame_rate,pix_fmt:format=nb_streams",
            "-of",
            "json",
            filepath,
        ],
        capture_output=True,
        text=True,
        timeout=60,
    )
    result.check_returncode()
    return cast(dict[str, Any], json.loads(result.stdout))


def _ffprobe_has_audio(filepath: str) -> bool:
    """Check whether the file has at least one audio stream."""
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_type",
            "-of",
            "json",
            filepath,
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if result.returncode != 0:
        return False
    data = json.loads(result.stdout)
    streams = data.get("streams", [])
    return len(streams) > 0


def _cleanup_video_failure(
    photo_id: str,
    object_key: str,
    s3_client: "S3Client",
    bucket: str,
    error_message: str,
    derivative_keys: list[str] | None = None,
    *,
    processing_attempt: str | None = None,
) -> None:
    """Delete original S3 object + derivatives and mark photo as FAILED with decremented quota.

    This is a best-effort cleanup. The hourly cleanup_orphaned_uploads_task
    sweeps any S3 objects left behind.
    """
    # Claim the failure before deleting anything. A late duplicate cannot remove
    # the successfully published original. Orphan cleanup handles interrupted S3 work.
    with task_db_session() as db_cleanup:
        failure = {"photo_id": photo_id, "object_key": object_key, "processing_attempt": processing_attempt, "status": "error", "message": error_message}
        if not _apply_video_results(db_cleanup, [failure]):
            return
    try:
        s3_client.delete_object(Bucket=bucket, Key=object_key)
    except ClientError as delete_error:
        logger.warning("Failed to delete invalid video S3 object %s: %s", object_key, delete_error)

    if derivative_keys:
        for dkey in derivative_keys:
            try:
                s3_client.delete_object(Bucket=bucket, Key=dkey)
            except ClientError as delete_error:
                logger.warning("Failed to delete derivative S3 object %s: %s", dkey, delete_error)


def _apply_video_results(db: Session, results: list[dict]) -> bool:
    """Apply matching attempts under lock and report whether a failure was claimed."""
    pending = {(uuid.UUID(result["photo_id"]), result.get("processing_attempt")): result for result in results if result["status"] != "skipped"}
    if not pending:
        return False
    photo_ids = [photo_id for photo_id, _ in pending]
    galleries = select(Gallery.id).where(Gallery.id.in_(select(Photo.gallery_id).where(Photo.id.in_(photo_ids))), Gallery.is_deleted.is_(False))
    db.execute(galleries.order_by(Gallery.id).with_for_update(read=True))
    stmt = (
        select(Photo, Gallery.owner_id)
        .join(Photo.gallery)
        .where(
            Photo.id.in_(photo_ids),
            Photo.status == PhotoUploadStatus.PROCESSING,
            Photo.media_type == MediaType.VIDEO.value,
            Gallery.is_deleted.is_(False),
            Photo.multipart_operation.is_distinct_from("cleaning"),
        )
        .order_by(Photo.id)
        .with_for_update(of=Photo)
    )
    totals: dict[uuid.UUID, int] = {}
    for photo, owner_id in db.execute(stmt):
        result = pending.get((photo.id, _attempt_id(photo)))
        if result is None or result.get("object_key", photo.object_key) != photo.object_key:
            continue
        photo.upload_dispatch_at = None
        photo.retry_dispatch_at = None
        if result["status"] == "success":
            photo.playback_object_key = result["playback_object_key"]
            photo.thumbnail_object_key = result["thumbnail_object_key"]
            photo.duration_ms = result["duration_ms"]
            photo.width, photo.height = result["width"], result["height"]
            photo.status = PhotoUploadStatus.SUCCESSFUL
            photo.processing_error = None
            continue
        photo.status = PhotoUploadStatus.FAILED
        photo.processing_error = result["message"]
        db.add(AdminEvent(owner_id=owner_id, target_id=photo.id, action="video_error", before=photo.display_name[:255], after=photo.processing_error[:255]))
        totals[owner_id] = totals.get(owner_id, 0) + photo.file_size
    _decrement_used_for_owner_totals(db, list(totals.items()))
    return bool(totals)


def _process_single_video(
    video_data: VideoTaskPayload,
    s3_client: "S3Client",
    bucket: str,
    existing_ids: set[str],
    result_tracker: BatchTaskResult,
) -> None:
    """Process a single video: validate, transcode, generate poster, and upload."""

    photo_id = video_data["photo_id"]
    object_key = video_data["object_key"]
    attempt = video_data.get("processing_attempt")
    result_count = len(result_tracker.results)

    try:
        # Check if photo was deleted
        if photo_id not in existing_ids:
            logger.info("Video %s no longer exists in database, skipping", photo_id)
            result_tracker.add_skipped(photo_id, "Photo deleted")
            return

        current_video = (
            select(Photo.id)
            .join(Photo.gallery)
            .where(
                Photo.id == photo_id,
                Photo.object_key == object_key,
                Photo.media_type == MediaType.VIDEO.value,
                Photo.status == PhotoUploadStatus.PROCESSING,
                Photo.processing_attempt == (uuid.UUID(attempt) if attempt is not None else None),
                Gallery.is_deleted.is_(False),
                Photo.multipart_operation.is_distinct_from("cleaning"),
            )
        )
        with task_db_session() as db_check:
            if db_check.scalar(current_video) is None:
                result_tracker.add_skipped(photo_id, "Video changed or deleted")
                return

        # Tag upload confirmed
        try:
            s3_client.put_object_tagging(
                Bucket=bucket,
                Key=object_key,
                Tagging={"TagSet": [{"Key": "upload-status", "Value": "confirmed"}]},
            )
        except ClientError as tag_error:
            if _is_retryable_s3_error(tag_error):
                raise VideoTransientError(f"Retryable S3 tag error for {photo_id}") from tag_error
            logger.warning("Failed to update S3 tag for %s: %s", object_key, tag_error)
        except Exception as tag_general_error:
            if _is_retryable_s3_error(tag_general_error):
                raise VideoTransientError(f"Retryable S3 tag error for {photo_id}") from tag_general_error
            logger.warning("Unexpected error updating S3 tag for %s: %s", object_key, tag_general_error)

        # --- Download original to temp file ---
        os.makedirs(VIDEO_TEMP_DIR, exist_ok=True)
        tmp_input_path: str | None = None
        tmp_output_path: str | None = None
        tmp_poster_path: str | None = None

        # Report original size for telemetry.
        try:
            head_response = s3_client.head_object(Bucket=bucket, Key=object_key)
            report_original_size(int(head_response.get("ContentLength", 0) or 0))
        except Exception:
            pass

        transcode_start = datetime.now(UTC)

        try:
            with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False, dir=VIDEO_TEMP_DIR) as tmp_input:
                tmp_input_path = tmp_input.name
                try:
                    s3_client.download_fileobj(bucket, object_key, tmp_input)
                except ClientError as s3_error:
                    error_code = cast(dict[str, Any], getattr(s3_error, "response", {}) or {}).get("Error", {}).get("Code", "")
                    if error_code == "NoSuchKey":
                        logger.warning("Video file %s not found in S3, marking as failed", object_key)
                        result_tracker.add_error(photo_id, "File not found in S3")
                        return
                    if _is_retryable_s3_error(s3_error):
                        raise VideoTransientError(f"Retryable S3 download error for {photo_id}") from s3_error
                    logger.error("S3 non-retryable error for video %s: %s", photo_id, str(s3_error))
                    result_tracker.add_error(photo_id, "S3 download failed")
                    return

            # --- ffprobe validation ---
            try:
                probe_data = _ffprobe_streams(tmp_input_path)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as probe_error:
                logger.error("ffprobe failed for video %s: %s", photo_id, probe_error)
                report_processing_error("ffprobe_validation_failed", object_key)
                _cleanup_video_failure(photo_id, object_key, s3_client, bucket, "ffprobe validation failed", processing_attempt=attempt)
                result_tracker.add_error(photo_id, "ffprobe validation failed")
                return

            streams = probe_data.get("streams", [])
            if not streams:
                logger.error("No video stream found in %s", photo_id)
                report_processing_error("no_video_stream", object_key)
                _cleanup_video_failure(photo_id, object_key, s3_client, bucket, "No video stream found", processing_attempt=attempt)
                result_tracker.add_error(photo_id, "No video stream found")
                return

            video_stream = streams[0]
            duration = float(video_stream.get("duration", 0) or 0)
            width = int(video_stream.get("width", 0) or 0)
            height = int(video_stream.get("height", 0) or 0)
            nb_streams = int(probe_data.get("format", {}).get("nb_streams", video_stream.get("nb_streams", 1)) or 1)

            # Parse source FPS from r_frame_rate (format: "30000/1001" or "30/1")
            r_frame_rate = video_stream.get("r_frame_rate", "30/1") or "30/1"
            try:
                num, den = r_frame_rate.split("/")
                source_fps = float(num) / float(den) if float(den) != 0 else 30.0
            except ValueError, ZeroDivisionError:
                source_fps = 30.0
            target_fps = min(60.0, source_fps)

            if duration <= 0:
                logger.error("Video %s has zero or negative duration", photo_id)
                report_processing_error("invalid_duration", object_key)
                _cleanup_video_failure(photo_id, object_key, s3_client, bucket, "Invalid video duration", processing_attempt=attempt)
                result_tracker.add_error(photo_id, "Invalid video duration")
                return

            if duration > MAX_VIDEO_DURATION_SECONDS:
                logger.error("Video %s duration %.1fs exceeds maximum %ds", photo_id, duration, MAX_VIDEO_DURATION_SECONDS)
                report_processing_error("duration_exceeded", object_key)
                _cleanup_video_failure(
                    photo_id,
                    object_key,
                    s3_client,
                    bucket,
                    f"Video duration {duration:.1f}s exceeds maximum {MAX_VIDEO_DURATION_SECONDS}s",
                    processing_attempt=attempt,
                )
                result_tracker.add_error(photo_id, "Video too long")
                return

            if nb_streams > 20:
                logger.error("Video %s has %d streams (too many)", photo_id, nb_streams)
                report_processing_error("too_many_streams", object_key)
                _cleanup_video_failure(photo_id, object_key, s3_client, bucket, "Too many streams", processing_attempt=attempt)
                result_tracker.add_error(photo_id, "Too many streams")
                return

            duration_ms = int(duration * 1000)
            has_audio = _ffprobe_has_audio(tmp_input_path)

            # Fast path: remux video when already web-compatible H.264
            source_codec = (video_stream.get("codec_name") or "").lower()
            source_pix_fmt = (video_stream.get("pix_fmt") or "").lower()
            can_remux = source_codec == "h264" and width <= 1280 and source_pix_fmt == "yuv420p" and source_fps <= 60.0
            # --- Transcode with ffmpeg ---
            with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False, dir=VIDEO_TEMP_DIR) as tmp_out:
                tmp_output_path = tmp_out.name

            if can_remux:
                # Video already web-compatible — copy stream, only re-encode audio
                ffmpeg_cmd = [
                    "ffmpeg",
                    "-y",
                    "-i",
                    tmp_input_path,
                    "-c:v",
                    "copy",
                ]
                if has_audio:
                    ffmpeg_cmd += ["-c:a", "aac", "-b:a", "128k"]
                else:
                    ffmpeg_cmd += ["-an"]
                ffmpeg_cmd += ["-f", "mp4", "-movflags", "+faststart", tmp_output_path]
            else:
                # Build filter chain only for what actually needs changing
                filters: list[str] = []
                if width > 1280:
                    filters.append("scale='min(1280,iw)':-2,format=yuv420p")
                elif source_pix_fmt not in ("yuv420p", ""):
                    filters.append("format=yuv420p")
                if abs(target_fps - source_fps) > 0.01:
                    filters.append(f"fps=fps={target_fps}")

                ffmpeg_cmd = [
                    "ffmpeg",
                    "-y",
                    "-i",
                    tmp_input_path,
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "26",
                    "-maxrate",
                    "2M",
                    "-bufsize",
                    "4M",
                ]
                if filters:
                    ffmpeg_cmd += ["-vf", ",".join(filters)]
                if has_audio:
                    ffmpeg_cmd += ["-c:a", "aac", "-b:a", "128k"]
                else:
                    ffmpeg_cmd += ["-an"]
                ffmpeg_cmd += ["-f", "mp4", tmp_output_path]

            try:
                subprocess.run(
                    ffmpeg_cmd,
                    capture_output=True,
                    text=True,
                    timeout=1800,  # 30 min for long transcodes
                    check=True,
                )
            except subprocess.CalledProcessError as ffmpeg_error:
                logger.error("ffmpeg transcode failed for video %s: %s", photo_id, ffmpeg_error.stderr[-2000:] if ffmpeg_error.stderr else str(ffmpeg_error))
                report_processing_error("transcode_failed", object_key)
                _cleanup_video_failure(photo_id, object_key, s3_client, bucket, "Video transcoding failed", processing_attempt=attempt)
                result_tracker.add_error(photo_id, "Video transcoding failed")
                return
            except subprocess.TimeoutExpired as timeout_err:
                logger.error("ffmpeg transcode timed out for video %s", photo_id)
                raise VideoTransientError(f"ffmpeg transcode timed out for {photo_id}") from timeout_err

            # --- Generate poster frame ---
            poster_ts = min(5.0, duration * 0.1)
            with tempfile.NamedTemporaryFile(suffix=".png", delete=False, dir=VIDEO_TEMP_DIR) as tmp_poster_file:
                tmp_poster_path = tmp_poster_file.name

            poster_cmd = [
                "ffmpeg",
                "-y",
                "-ss",
                str(poster_ts),
                "-i",
                tmp_input_path,
                "-frames:v",
                "1",
                "-q:v",
                "2",
                tmp_poster_path,
            ]
            try:
                subprocess.run(poster_cmd, capture_output=True, text=True, timeout=30, check=True)
            except subprocess.CalledProcessError, subprocess.TimeoutExpired:
                # Fall back to first frame
                logger.warning("Poster extraction at %.1fs failed for %s, falling back to first frame", poster_ts, photo_id)
                poster_cmd = [
                    "ffmpeg",
                    "-y",
                    "-ss",
                    "0",
                    "-i",
                    tmp_input_path,
                    "-frames:v",
                    "1",
                    "-q:v",
                    "2",
                    tmp_poster_path,
                ]
                try:
                    subprocess.run(poster_cmd, capture_output=True, text=True, timeout=30, check=True)
                except subprocess.CalledProcessError, subprocess.TimeoutExpired:
                    _cleanup_video_failure(photo_id, object_key, s3_client, bucket, "Poster frame generation failed", processing_attempt=attempt)
                    raise

            # Convert poster PNG to AVIF via create_thumbnail
            try:
                with open(tmp_poster_path, "rb") as pf:
                    poster_png_bytes = pf.read()
                poster_avif_bytes, poster_w, poster_h = create_thumbnail(poster_png_bytes)
            except Exception as poster_error:
                logger.error("Poster AVIF creation failed for %s: %s", photo_id, poster_error)
                _cleanup_video_failure(photo_id, object_key, s3_client, bucket, "Poster frame generation failed", processing_attempt=attempt)
                result_tracker.add_error(photo_id, "Poster generation failed")
                return

            # --- Check photo still exists before uploading derivatives ---
            with task_db_session() as db_check:
                if db_check.scalar(current_video) is None:
                    result_tracker.add_skipped(photo_id, "Video changed or deleted during processing")
                    return

            # --- Upload playback MP4 ---
            playback_key = _attempt_key(generate_playback_object_key(object_key), attempt)
            try:
                with open(tmp_output_path, "rb") as mp4_file:
                    s3_client.upload_fileobj(
                        mp4_file,
                        bucket,
                        playback_key,
                        ExtraArgs={
                            "ContentType": "video/mp4",
                            "CacheControl": "public, max-age=31536000, immutable",
                        },
                    )
            except Exception as upload_error:
                if _is_retryable_s3_error(upload_error):
                    raise VideoTransientError(f"Retryable S3 upload error for playback {photo_id}") from upload_error
                raise

            # --- Upload poster AVIF ---
            poster_key = _attempt_key(generate_thumbnail_object_key(object_key), attempt)
            poster_io = io.BytesIO(poster_avif_bytes)
            try:
                s3_client.upload_fileobj(
                    poster_io,
                    bucket,
                    poster_key,
                    ExtraArgs={
                        "ContentType": "image/avif",
                        "CacheControl": "public, max-age=31536000, immutable",
                    },
                )
            except Exception as upload_error:
                if _is_retryable_s3_error(upload_error):
                    raise VideoTransientError(f"Retryable S3 upload error for poster {photo_id}") from upload_error
                _cleanup_video_failure(
                    photo_id,
                    object_key,
                    s3_client,
                    bucket,
                    "Poster upload failed",
                    derivative_keys=[playback_key],
                    processing_attempt=attempt,
                )
                result_tracker.add_error(photo_id, "Poster upload failed")
                return
            logger.info("Successfully processed video %s", photo_id)
            report_transcode_duration((datetime.now(UTC) - transcode_start).total_seconds())
            try:
                playback_size = os.path.getsize(tmp_output_path) if tmp_output_path else 0
                poster_size = len(poster_avif_bytes)
                report_derivative_sizes(playback_size, poster_size)
            except Exception:
                pass
            del poster_avif_bytes
            result_tracker.add_success(
                photo_id,
                playback_object_key=playback_key,
                thumbnail_object_key=poster_key,
                duration_ms=duration_ms,
                width=width,
                height=height,
            )

        finally:
            # Clean up temp files
            for tmp_path in (tmp_input_path, tmp_output_path, tmp_poster_path):
                if tmp_path and os.path.isfile(tmp_path):
                    with contextlib.suppress(OSError):
                        os.unlink(tmp_path)

    except VideoTransientError, SoftTimeLimitExceeded:
        raise
    except Exception as e:
        logger.exception("Failed to process video %s: %s", photo_id, e)
        result_tracker.add_error(photo_id, "Video processing failed", exception=e)
    finally:
        if len(result_tracker.results) > result_count:
            result_tracker.results[-1].update(object_key=object_key, processing_attempt=attempt)


def _batch_update_video_results(results: list[dict], result_tracker: BatchTaskResult) -> None:
    """Update database records for processed videos."""

    try:
        with task_db_session() as db:
            _apply_video_results(db, results)

    except Exception as exc:
        logger.exception("Failed to batch update video results: %s", exc)
        raise VideoTransientError("Failed to update video results") from exc


@celery_app.task(
    name="process_videos_batch",
    bind=True,
    max_retries=5,
    queue="video",
    rate_limit="10/s",
    acks_late=True,
    autoretry_for=(VideoTransientError,),
    retry_backoff=True,
    retry_backoff_max=120,
    retry_jitter=True,
    soft_time_limit=2400,  # 40 min — ffmpeg timeout is 1800s, leaves 600s cleanup headroom
    time_limit=2500,  # Hard limit above soft limit so SoftTimeLimitExceeded cleanup can run
)
def process_videos_batch_task(self, videos: list[VideoTaskPayload]) -> dict:
    """Background task to process videos: validate, transcode, and generate posters."""
    if self.request.retries:
        report_retry()
    logger.info("Starting batch video processing for %s videos", len(videos))

    s3_client = get_s3_client()
    bucket = get_s3_settings().bucket

    result_tracker = BatchTaskResult(len(videos))

    photo_ids = [v["photo_id"] for v in videos]
    existing_ids = _get_existing_photo_ids(photo_ids)

    try:
        for video_data in videos:
            _process_single_video(video_data, s3_client, bucket, existing_ids, result_tracker)
    except SoftTimeLimitExceeded:
        logger.warning("Video batch soft time limit exceeded; persisting completed, requeuing remainder")

        # Completed results follow input order; two attempts may share a photo ID.
        unfinished = videos[len(result_tracker.results) :]

        if unfinished and self.request.retries < self.max_retries:
            if result_tracker.results:
                _batch_update_video_results(result_tracker.results, result_tracker)
            logger.info(
                "Requeuing %d unfinished videos (retry %d/%d)",
                len(unfinished),
                self.request.retries + 1,
                self.max_retries,
            )
            raise self.retry(args=[unfinished]) from None

        if unfinished:
            logger.warning(
                "Max retries (%d) exhausted; marking %d videos as FAILED",
                self.max_retries,
                len(unfinished),
            )
            for v in unfinished:
                result_tracker.add_error(v["photo_id"], "Video processing timed out after max retries")
                result_tracker.results[-1].update(object_key=v["object_key"], processing_attempt=v.get("processing_attempt"))

    if result_tracker.results:
        _batch_update_video_results(result_tracker.results, result_tracker)

    logger.info(
        "Video batch completion: %s success, %s skipped, %s failed",
        result_tracker.successful,
        result_tracker.skipped,
        result_tracker.failed,
    )
    return result_tracker.to_dict()


@celery_app.task(name="cleanup_video_temp_files")
def cleanup_video_temp_files_task() -> dict[str, int]:
    """Delete stale files left by interrupted video-processing workers."""
    threshold = datetime.now(UTC).timestamp() - VIDEO_TEMP_MAX_AGE_SECONDS
    deleted_count = 0
    failed_count = 0

    try:
        entries = os.scandir(VIDEO_TEMP_DIR)
    except FileNotFoundError:
        return {"deleted_count": 0, "failed_count": 0}
    except OSError as error:
        logger.warning("Failed to scan video temp directory %s: %s", VIDEO_TEMP_DIR, error)
        return {"deleted_count": 0, "failed_count": 1}

    with entries:
        for entry in entries:
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                if entry.stat(follow_symlinks=False).st_mtime >= threshold:
                    continue
                os.unlink(entry.path)
                deleted_count += 1
            except OSError as error:
                failed_count += 1
                logger.warning("Failed to delete stale video temp file %s: %s", entry.path, error)

    logger.info(
        "Video temp cleanup removed %s stale files (%s failures)",
        deleted_count,
        failed_count,
    )
    return {"deleted_count": deleted_count, "failed_count": failed_count}


@celery_app.task(name="cleanup_refresh_token_sessions")
def cleanup_refresh_token_sessions_task() -> dict[str, int | float]:
    """Delete refresh-session audit state only after a bounded retention window."""
    started_at = time.monotonic()
    audit_threshold = datetime.now(UTC) - timedelta(days=REFRESH_SESSION_AUDIT_RETENTION_DAYS)
    deleted_count = 0

    while True:
        with task_db_session() as db:
            stale_for_audit_cleanup = or_(
                and_(
                    RefreshTokenSession.revoked_at.is_(None),
                    RefreshTokenSession.expires_at < audit_threshold,
                ),
                and_(
                    RefreshTokenSession.revoked_at.is_not(None),
                    RefreshTokenSession.revoked_at < audit_threshold,
                ),
            )
            stale_hashes = (
                select(RefreshTokenSession.jti_hash).where(stale_for_audit_cleanup).order_by(RefreshTokenSession.expires_at, RefreshTokenSession.jti_hash).limit(REFRESH_SESSION_CLEANUP_BATCH_SIZE)
            )
            result = db.execute(
                delete(RefreshTokenSession).where(
                    RefreshTokenSession.jti_hash.in_(stale_hashes),
                    stale_for_audit_cleanup,
                )
            )
            chunk_deleted = max(int(getattr(result, "rowcount", 0) or 0), 0)

        deleted_count += chunk_deleted
        if chunk_deleted < REFRESH_SESSION_CLEANUP_BATCH_SIZE:
            break

    duration = time.monotonic() - started_at
    REFRESH_SESSION_CLEANUP_ROWS.inc(deleted_count)
    REFRESH_SESSION_CLEANUP_DURATION.observe(duration)
    logger.info(
        "Refresh-session cleanup removed %s rows in %.3fs (audit retention: %s days)",
        deleted_count,
        duration,
        REFRESH_SESSION_AUDIT_RETENTION_DAYS,
    )
    return {"deleted_count": deleted_count, "duration_seconds": duration}


@celery_app.task(
    name="cleanup_orphaned_uploads",
    bind=True,
    max_retries=5,
    autoretry_for=(ThumbnailTransientError,),
    retry_backoff=True,
    retry_backoff_max=120,
    retry_jitter=True,
)
def cleanup_orphaned_uploads_task(self) -> dict:
    """Remove abandoned uploads after their lease, or the legacy retention window."""
    from viewport.repositories.multipart_repository import drain_multipart_cleanup

    drain_multipart_cleanup()
    now = datetime.now(UTC).replace(tzinfo=None)
    logger.info("Starting orphaned uploads cleanup")

    s3_client = get_s3_client()
    bucket = get_s3_settings().bucket
    batch_size = 250
    with task_db_session() as db:
        db.execute(delete(AdminEvent).where(AdminEvent.actor_id.is_(None), AdminEvent.created_at < datetime.now(UTC) - timedelta(days=30)))

    total_deleted = 0

    while True:
        with task_db_session() as db:
            stmt = (
                select(Photo)
                .join(Photo.gallery)
                .where(
                    Gallery.is_deleted.is_(False),
                    or_(Photo.multipart_operation_until.is_(None), Photo.multipart_operation_until <= now),
                    or_(
                        Photo.multipart_operation == "cleaning",
                        and_(
                            Photo.status.in_([PhotoUploadStatus.PENDING, PhotoUploadStatus.FAILED]),
                            or_(
                                Photo.upload_expires_at <= now,
                                and_(Photo.upload_expires_at.is_(None), Photo.uploaded_at < now - timedelta(minutes=30)),
                            ),
                        ),
                    ),
                )
                .order_by(Photo.uploaded_at, Photo.id)
                .with_for_update(of=Photo, skip_locked=True)
                .limit(batch_size)
            )
            chunk = db.execute(stmt).scalars().all()
            if not chunk:
                if total_deleted == 0:
                    logger.info("No photos found to clean up")
                break

            token = _claim_media_cleanup(chunk)
            # Keep the storage snapshot after commit, not a checked-out connection.
            db.flush()
            for photo in chunk:
                db.expunge(photo)

        photo_ids = []
        object_keys = []
        for photo in chunk:
            try:
                if photo.multipart_upload_id:
                    _abort_upload(s3_client, bucket, photo.object_key, photo.multipart_upload_id)
                if photo.media_type == MediaType.IMAGE.value and photo.status == PhotoUploadStatus.SUCCESSFUL:
                    _delete_rotation_assets(s3_client, bucket, photo.id, photo.gallery_id, photo.object_key, photo.thumbnail_object_key)
            except SoftTimeLimitExceeded:
                raise
            except Exception:
                # Its claim excludes just this upload from the rest of this run.
                logger.warning("Could not remove storage for photo %s; retaining it for retry", photo.id, exc_info=True)
                continue
            photo_ids.append(photo.id)
            object_keys.append(photo.object_key)
            object_keys.extend(key for key in (photo.thumbnail_object_key, photo.playback_object_key, photo.publication_object_key) if key and key != photo.object_key)

        if object_keys:
            delete_request = cast("DeleteTypeDef", {"Objects": [{"Key": key} for key in object_keys]})
            try:
                response = s3_client.delete_objects(Bucket=bucket, Delete=delete_request)
            except Exception as error:
                if _is_retryable_s3_error(error):
                    raise ThumbnailTransientError("Retryable batch storage cleanup failure") from error
                raise
            if errors := response.get("Errors"):
                raise ThumbnailTransientError(f"S3 partial delete errors: {errors}")
            total_deleted += _finish_media_cleanup(photo_ids, token, expired=True)

    logger.info("Cleaned up %s orphaned photo records", total_deleted)
    return {"deleted_count": total_deleted}


def _delete_gallery_objects(gallery_id: str, *, abort_uploads: bool = False) -> int:
    s3_client = get_s3_client()
    bucket = get_s3_settings().bucket
    prefix = f"{gallery_id}/"

    deleted_objects = 0
    if abort_uploads:
        for page in s3_client.get_paginator("list_multipart_uploads").paginate(Bucket=bucket, Prefix=prefix):
            for upload in page.get("Uploads", []):
                try:
                    s3_client.abort_multipart_upload(Bucket=bucket, Key=upload["Key"], UploadId=upload["UploadId"])
                except ClientError as exc:
                    if exc.response["Error"]["Code"] != "NoSuchUpload":
                        raise

    list_params: dict = {"Bucket": bucket, "Prefix": prefix}
    while True:
        response = s3_client.list_objects_v2(**list_params)
        keys = [{"Key": obj["Key"]} for obj in response.get("Contents", [])]
        for i in range(0, len(keys), 1000):
            batch = keys[i : i + 1000]
            result = s3_client.delete_objects(Bucket=bucket, Delete=cast("DeleteTypeDef", {"Objects": batch}))
            if errors := result.get("Errors"):
                raise RuntimeError(f"S3 partial delete errors: {errors}")
            deleted_objects += len(batch)
        if not response.get("IsTruncated"):
            return deleted_objects
        list_params["ContinuationToken"] = response["NextContinuationToken"]


def _finish_gallery_cleanup(gallery_id: uuid.UUID, lease: datetime, final_pass: bool) -> None:
    with task_db_session() as db:
        gallery = db.execute(select(Gallery.owner_id, Gallery.project_id).where(Gallery.id == gallery_id, Gallery.is_deleted.is_(True)).with_for_update()).one_or_none()
        if gallery is not None:
            # Freeze statuses before touching parent rows or the owner's quota.
            # Use NOWAIT for the project and owner so a busy parent cannot
            # stall cleanup of the remaining prefixes.
            photos = select(Photo.status, Photo.file_size).where(Photo.gallery_id == gallery_id).order_by(Photo.id).with_for_update().cte()
            used, reserved = db.execute(
                select(
                    func.coalesce(func.sum(photos.c.file_size).filter(photos.c.status.in_([PhotoUploadStatus.SUCCESSFUL, PhotoUploadStatus.PROCESSING])), 0),
                    func.coalesce(func.sum(photos.c.file_size).filter(photos.c.status == PhotoUploadStatus.PENDING), 0),
                )
            ).one()
            if gallery.project_id is not None:
                db.execute(select(Project.id).where(Project.id == gallery.project_id).with_for_update(nowait=True, key_share=True))
            db.execute(select(User.id).where(User.id == gallery.owner_id).with_for_update(nowait=True, key_share=True))

        # Account deletion can remove the gallery while S3 is busy. The
        # prefix still needs the final pass, but no account remains to debit.
        claim = select(AccountCleanup).where(AccountCleanup.gallery_id == gallery_id, AccountCleanup.due_at == lease).with_for_update()
        job = db.scalar(claim)
        if job is None:
            return
        if gallery is not None:
            db.execute(delete(Gallery).where(Gallery.id == gallery_id))
            db.execute(
                update(User).where(User.id == gallery.owner_id).values(storage_used=func.greatest(User.storage_used - used, 0), storage_reserved=func.greatest(User.storage_reserved - reserved, 0))
            )
        if final_pass:
            db.delete(job)
        else:
            job.final_pass = True
            job.due_at = datetime.now(UTC) + timedelta(hours=24)


def _sweep_gallery(gallery_id: uuid.UUID | None = None) -> int | None:
    """Claim one due prefix. A stale task must never touch an active gallery."""
    with task_db_session() as db:
        if gallery_id is not None:
            # Old tasks may predate the durable queue. Only tombstones qualify.
            tombstone = select(Gallery.id).where(Gallery.id == gallery_id, Gallery.is_deleted.is_(True))
            db.execute(insert(AccountCleanup).from_select([AccountCleanup.gallery_id], tombstone).on_conflict_do_nothing())
        live = select(Gallery.id).where(Gallery.id == AccountCleanup.gallery_id, Gallery.is_deleted.is_(False)).exists()
        stmt = select(AccountCleanup).where(AccountCleanup.due_at <= func.now(), ~live)
        if gallery_id is not None:
            stmt = stmt.where(AccountCleanup.gallery_id == gallery_id)
        job = db.scalar(stmt.order_by(AccountCleanup.due_at).limit(1).with_for_update(skip_locked=True))
        if job is None:
            return None
        target, final_pass = job.gallery_id, job.final_pass
        lease = datetime.now(UTC) + timedelta(minutes=5)
        job.due_at = lease

    try:
        deleted = _delete_gallery_objects(str(target), abort_uploads=True)
        _finish_gallery_cleanup(target, lease, final_pass)
        return deleted
    except Exception:
        # Let a targeted Celery retry reclaim the prefix rather than waiting
        # out the lease. Beat backs off failed prefixes to avoid a hot loop.
        if gallery_id is not None:
            with task_db_session() as db:
                db.execute(update(AccountCleanup).where(AccountCleanup.gallery_id == target, AccountCleanup.due_at == lease).values(due_at=func.now()))
        raise


@celery_app.task(name="cleanup_deleted_accounts")
def cleanup_deleted_accounts_task() -> int:
    """Recover missed gallery deletes and sweep late writes after either kind of deletion."""
    completed = 0
    for _ in range(100):
        try:
            if _sweep_gallery() is None:
                break
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.exception("Storage cleanup failed; lease will expire")
            continue
        completed += 1
    return completed


@celery_app.task(name="delete_gallery_data", bind=True, max_retries=3, acks_late=True)
def delete_gallery_data_task(self, gallery_id: str) -> dict:
    """Nudge the durable cleanup queue after a gallery or project deletion."""
    try:
        return {"deleted_objects": _sweep_gallery(uuid.UUID(gallery_id)) or 0}
    except Exception as exc:
        logger.exception("Failed to delete gallery data for %s", gallery_id)
        raise self.retry(exc=exc, countdown=30) from exc


@celery_app.task(name="reconcile_storage_quotas")
def reconcile_storage_quotas_task() -> dict:
    """Recalculate storage_used and storage_reserved for all users to fix any drifts.

    This is a safety task that ensures DB counters match the actual photo records.
    Can be run periodically (e.g., once a day).
    """
    from itertools import batched

    from viewport.repositories.user_repository import storage_by_owner

    updated_users = 0
    with task_db_session() as db:
        # Find drift in one snapshot. A full scan must not lock every uploader.
        totals = storage_by_owner().subquery()
        used, held = func.coalesce(totals.c.used, 0), func.coalesce(totals.c.held, 0)
        drift = or_(User.storage_used != used, User.storage_reserved != held)
        reconciled_users, candidates = db.execute(
            select(func.count(User.id), func.array_agg(User.id).filter(drift))
            .outerjoin(totals, totals.c.owner_id == User.id)
            .where(totals.c.deleting.is_not(True), or_(used != 0, held != 0, User.storage_used != 0, User.storage_reserved != 0))
        ).one()

        for owner_ids in batched(candidates or (), 100, strict=False):
            # An upload may have committed since the scan. Lock before taking
            # a fresh snapshot, in stable order, and only for this batch.
            users = db.scalars(select(User).where(User.id.in_(owner_ids)).order_by(User.id).with_for_update()).all()
            rows = db.execute(storage_by_owner().where(Gallery.owner_id.in_(owner_ids)))
            by_owner = {row.owner_id: row for row in rows}
            for user in users:
                row = by_owner.get(user.id)
                if row and row.deleting:
                    continue
                actual_used = int(row.used or 0) if row else 0
                actual_reserved = int(row.held or 0) if row else 0
                if (user.storage_used, user.storage_reserved) == (actual_used, actual_reserved):
                    continue
                logger.warning(
                    "Quota drift detected for user %s: used (%s -> %s), reserved (%s -> %s)",
                    user.id,
                    user.storage_used,
                    actual_used,
                    user.storage_reserved,
                    actual_reserved,
                )
                user.storage_used = actual_used
                user.storage_reserved = actual_reserved
                updated_users += 1
            db.commit()

    return {"reconciled_users": reconciled_users, "updated_users": updated_users}


def publish_media_retry(target: uuid.UUID, object_key: str, kind: str, attempt: uuid.UUID) -> None:
    task = process_videos_batch_task if kind == MediaType.VIDEO else create_thumbnails_batch_task
    task.delay([ThumbnailTaskItem(target, object_key, attempt).to_payload()])


def _dispatch_pending_retries(threshold: datetime, limit: int) -> None:
    # The API normally publishes immediately. Recover a crash or lost broker acknowledgement
    # without holding database locks across network calls or charging the owner again.
    with task_db_session() as db:
        pending = db.execute(
            select(Photo.id, Photo.object_key, Photo.media_type, Photo.processing_attempt)
            .join(Photo.gallery)
            .where(
                Photo.retry_dispatch_at <= threshold,
                Photo.processing_attempt.is_not(None),
                Photo.status == PhotoUploadStatus.PROCESSING,
                Photo.multipart_operation.is_distinct_from("cleaning"),
                Gallery.is_deleted.is_(False),
            )
            .order_by(Photo.retry_dispatch_at)
            .limit(limit)
        ).all()
    for target, key, kind, attempt in pending:
        assert attempt is not None
        publish_media_retry(target, key, kind, attempt)
        with task_db_session() as db:
            db.execute(update(Photo).where(Photo.id == target, Photo.processing_attempt == attempt).values(retry_dispatch_at=None))


@celery_app.task(name="reconcile_successful_uploads")
def reconcile_successful_uploads_task() -> dict:
    """Recover pending retry dispatches and repair missing image metadata."""

    now = datetime.now(UTC).replace(tzinfo=None)
    threshold = now - timedelta(minutes=5)
    max_batch = 500
    _dispatch_pending_retries(threshold, max_batch)

    with task_db_session() as db:
        stmt = (
            select(Photo.id, Photo.object_key, Photo.processing_attempt)
            .join(Photo.gallery)
            .where(
                or_(Photo.status == PhotoUploadStatus.SUCCESSFUL, and_(Photo.status == PhotoUploadStatus.PROCESSING, Photo.processing_attempt.is_(None))),
                Photo.upload_dispatch_at.is_(None),
                Photo.multipart_operation.is_distinct_from("cleaning"),
                Gallery.is_deleted.is_(False),
                Photo.media_type == MediaType.IMAGE.value,
                Photo.rotation_status.not_in(ROTATION_PENDING_STATUSES),
                Photo.uploaded_at < threshold,
                or_(
                    Photo.width.is_(None),
                    Photo.height.is_(None),
                    Photo.thumbnail_object_key == Photo.object_key,
                ),
            )
            .limit(max_batch)
        )
        rows = db.execute(stmt).all()

    photos = to_thumbnail_task_payloads(ThumbnailTaskItem(row[0], row[1], row[2]) for row in rows)
    for batch in chunk_thumbnail_task_payloads(photos):
        create_thumbnails_batch_task.delay(batch)
    logger.info("Requeued %s successful uploads missing thumbnails/metadata", len(photos))
    return {"requeued_count": len(photos)}


@celery_app.task(name="notify_selection_submitted", bind=True, max_retries=3, acks_late=True)
def notify_selection_submitted_task(self, payload: dict[str, Any]) -> dict[str, Any]:
    """Send a lightweight submit notification marker for selection completion.

    MVP behavior:
    - mark the submit event in Redis for observability/idempotency across workers
    - log the payload so operators can route it to email/Telegram infrastructure
    """
    sharelink_id = str(payload.get("sharelink_id") or "")
    session_id = str(payload.get("session_id") or "")
    if not sharelink_id or not session_id:
        raise ValueError("sharelink_id and session_id are required")

    # Run all Redis + logging in a single event loop instead of spinning a fresh
    # asyncio.run() per call (each run_async() is a separate loop + round-trip).
    result = run_async(_notify_selection_submitted(sharelink_id, session_id, payload))
    return result if isinstance(result, dict) else {"sent": False, "deduped": False}


async def _notify_selection_submitted(sharelink_id: str, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """Dedupe + emit the selection-submitted notification in one coroutine.

    Marks the submit event in Redis for cross-worker idempotency and logs the
    payload for downstream routing. Returns ``{"sent": False, "deduped": True}``
    without emitting the log when the session was already seen.
    """
    dedupe_key = f"{SELECTION_SUBMIT_NOTIFY_KEY_PREFIX}{session_id}"

    redis_service = None
    try:
        # Isolate Redis dedupe from the logging path: any unexpected error
        # while connecting/getting/setting must NOT block the selection-submitted
        # log below, so the notification still gets emitted downstream.
        try:
            redis_service = await RedisService.create()
        except Exception as redis_create_exc:
            logger.warning("Redis unavailable for selection dedupe, proceeding without dedupe: %s", redis_create_exc)
            redis_service = None
        if redis_service is not None and redis_service.is_available:
            try:
                already_seen = await redis_service.get(dedupe_key)
            except Exception as redis_get_exc:
                logger.warning("Redis GET failed for selection dedupe, proceeding without dedupe: %s", redis_get_exc)
                already_seen = None
            if already_seen:
                logger.info("Selection submit notification already sent for session %s", session_id)
                return {"sent": False, "deduped": True}
            try:
                await redis_service.set(
                    dedupe_key,
                    datetime.now(UTC).isoformat(),
                    ex=SELECTION_SUBMIT_NOTIFY_TTL_SECONDS,
                )
            except Exception as redis_set_exc:
                logger.warning("Redis SET failed for selection dedupe, proceeding without dedupe: %s", redis_set_exc)
    finally:
        if redis_service is not None:
            await redis_service.close()

    logger.info(
        "Selection submitted notification",
        extra={
            "sharelink_id": sharelink_id,
            "session_id": session_id,
            "client_name": payload.get("client_name"),
            "client_email": payload.get("client_email"),
            "selected_count": payload.get("selected_count"),
            "submitted_at": payload.get("submitted_at"),
        },
    )
    return {"sent": True, "deduped": False}


def run_async(coro: Any) -> Any:
    """Run async call from sync Celery task context."""
    import asyncio

    return asyncio.run(coro)
