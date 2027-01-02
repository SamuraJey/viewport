import asyncio
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from uuid import UUID, uuid4

from botocore.exceptions import ClientError
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.exceptions import HTTPException

from viewport.models.gallery import MediaType, MultipartCleanup, Photo, PhotoUploadStatus
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.user_repository import UserRepository
from viewport.s3_service import AsyncS3Client
from viewport.s3_utils import get_s3_client, get_s3_settings
from viewport.task_utils import task_db_session

logger = logging.getLogger(__name__)
VIDEO_PART_SIZE = 16 * 1024 * 1024
VIDEO_PART_PRESIGN_EXPIRY = 3600
_OPERATION_TIMEOUT = 30
_OPERATION_LEASE = timedelta(seconds=60)
_PREPARATION_LEASE = timedelta(minutes=10)
_CLEANUP_CLAIM = timedelta(minutes=15)
_CLEANUP_RETRY = timedelta(minutes=5)
Operation = Literal["completing", "aborting"]
MultipartStatus = Literal["pending", "completing", "aborting", "accepted", "failed"]


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _storage_code(exc: Exception) -> str | None:
    error = exc if isinstance(exc, ClientError) else exc.__cause__
    return error.response.get("Error", {}).get("Code") if isinstance(error, ClientError) else None


def _cleanup_insert(object_key: str, upload_id: str | None, due_at: datetime):
    stmt = insert(MultipartCleanup).values(object_key=object_key, upload_id=upload_id, due_at=due_at)
    return stmt.on_conflict_do_update(
        index_elements=[MultipartCleanup.object_key],
        set_={"upload_id": func.coalesce(stmt.excluded.upload_id, MultipartCleanup.upload_id), "due_at": func.greatest(stmt.excluded.due_at, MultipartCleanup.due_at)},
    )


def drain_multipart_cleanup() -> None:
    """Lease one exact key at a time; never retain a connection during storage I/O."""
    s3 = None
    for _ in range(10):
        now = _now()
        lease = now + _CLEANUP_CLAIM
        with task_db_session() as db:
            row = db.execute(
                select(MultipartCleanup.object_key, MultipartCleanup.upload_id)
                .where(MultipartCleanup.due_at <= now)
                .order_by(MultipartCleanup.due_at, MultipartCleanup.object_key)
                .limit(1)
                .with_for_update(skip_locked=True)
            ).one_or_none()
            if row is None:
                return
            key, upload_id = row
            db.execute(update(MultipartCleanup).where(MultipartCleanup.object_key == key).values(due_at=lease))
        success = False
        try:
            if s3 is None:
                s3 = get_s3_client()
            bucket = get_s3_settings().bucket
            if upload_id is not None:
                upload_ids = [upload_id]
            else:
                # A worker may have died after S3 created the upload but before
                # it could record the ID. The reserved key was never disclosed.
                uploads = s3.get_paginator("list_multipart_uploads").paginate(Bucket=bucket, Prefix=key)
                upload_ids = [item["UploadId"] for page in uploads for item in page.get("Uploads", []) if item["Key"] == key]
            for pending_id in upload_ids:
                try:
                    s3.abort_multipart_upload(Bucket=bucket, Key=key, UploadId=pending_id)
                except ClientError as exc:
                    if _storage_code(exc) != "NoSuchUpload":
                        raise
            s3.delete_object(Bucket=bucket, Key=key)
            success = True
        except Exception:
            logger.warning("Multipart cleanup failed; retaining exact-key obligation", exc_info=True)
        with task_db_session() as db:
            if success:
                db.execute(delete(MultipartCleanup).where(MultipartCleanup.object_key == key, MultipartCleanup.due_at == lease))
            else:
                db.execute(update(MultipartCleanup).where(MultipartCleanup.object_key == key, MultipartCleanup.due_at == lease).values(due_at=_now() + _CLEANUP_RETRY))


@dataclass(frozen=True, slots=True)
class _Target:
    id: UUID
    key: str
    upload_id: str
    filename: str
    size: int


@dataclass(frozen=True, slots=True)
class MultipartURLs:
    photo_id: UUID
    filename: str
    size: int
    upload_id: str | None = None
    urls: list[str] | None = None
    expires_in: int | None = None


def multipart_busy(photo: Photo) -> bool:
    return photo.multipart_operation_until is not None and photo.multipart_operation_until > _now()


def _status(photo: Photo) -> MultipartStatus:
    if photo.multipart_operation == "cleaning":
        return "failed"
    if photo.status in (PhotoUploadStatus.PROCESSING, PhotoUploadStatus.SUCCESSFUL):
        return "accepted"
    if photo.status != PhotoUploadStatus.PENDING:
        return "failed"
    if multipart_busy(photo):
        if photo.multipart_operation == "completing":
            return "completing"
        if photo.multipart_operation == "aborting":
            return "aborting"
    return "pending"


async def sign_multipart_parts(s3: AsyncS3Client, key: str, upload_id: str, size: int) -> list[str]:
    part_sizes = [min(VIDEO_PART_SIZE, size - offset) for offset in range(0, size, VIDEO_PART_SIZE)]
    async with asyncio.timeout(_OPERATION_TIMEOUT):
        return await s3.generate_presigned_upload_parts(object_key=key, upload_id=upload_id, part_sizes=part_sizes, expires_in=VIDEO_PART_PRESIGN_EXPIRY)


class MultipartRepository:
    def __init__(self, gallery: GalleryRepository, s3: AsyncS3Client) -> None:
        self.gallery = gallery
        self.db = gallery.db
        self.s3 = s3
        self.users = UserRepository(self.db)

    @staticmethod
    async def queue_abandoned(db: AsyncSession, photo: Photo) -> None:
        await db.execute(_cleanup_insert(photo.object_key, photo.multipart_upload_id, _now()))

    async def initialize(self, key: str, content_type: str) -> tuple[str, datetime]:
        # Record the exact key before contacting S3, including the ambiguous
        # create-response case. No row can be picked up while preparation lives.
        lease = _now() + _PREPARATION_LEASE
        async with self.db.begin():
            await self.db.execute(_cleanup_insert(key, None, lease))
        async with asyncio.timeout(_OPERATION_TIMEOUT):
            upload_id = await self.s3.create_multipart_upload(key, content_type)
        async with self.db.begin():
            await self.db.execute(update(MultipartCleanup).where(MultipartCleanup.object_key == key, MultipartCleanup.due_at == lease).values(upload_id=upload_id))
        return upload_id, lease

    async def hand_off(self, preparations: dict[str, datetime]) -> None:
        """Remove preparation entries atomically with insertion of their photo rows."""
        for key, lease in preparations.items():
            removed = await self.db.scalar(delete(MultipartCleanup).where(MultipartCleanup.object_key == key, MultipartCleanup.due_at == lease).returning(MultipartCleanup.object_key))
            if removed is None:
                raise HTTPException(503, "Multipart preparation expired; retry the upload")

    async def discard(self, key: str, upload_id: str) -> None:
        """An ambiguous COMMIT must not abort a transfer now owned by a photo."""
        async with self.db.begin():
            queued = await self.db.scalar(select(MultipartCleanup.upload_id).where(MultipartCleanup.object_key == key))
        if queued != upload_id:
            return
        try:
            async with asyncio.timeout(_OPERATION_TIMEOUT):
                await self.s3.abort_multipart_upload(key, upload_id)
        except Exception:
            logger.warning("Failed to abort unissued multipart upload; storage cleanup will retry", exc_info=True)
            return
        async with self.db.begin():
            await self.db.execute(delete(MultipartCleanup).where(MultipartCleanup.object_key == key))

    async def _locked_photo(self, gallery_id: UUID, owner_id: UUID, photo_id: UUID) -> Photo:
        if not await self.gallery.lock_upload_gallery(gallery_id, owner_id):
            raise HTTPException(404, "Gallery not found")
        photo = (await self.gallery.lock_upload_photos(gallery_id, [photo_id])).get(photo_id)
        if photo is None or photo.media_type != MediaType.VIDEO:
            raise HTTPException(404, "Multipart upload not found")
        return photo

    @staticmethod
    def _check_id(photo: Photo, upload_id: str, state: MultipartStatus) -> None:
        if state == "failed":
            raise HTTPException(410, "Multipart upload is no longer available")
        expected = photo.multipart_accepted_id if state == "accepted" else photo.multipart_upload_id
        # Older accepted videos did not retain the ID; photo ownership still applies.
        if expected != upload_id and not (state == "accepted" and expected is None):
            raise HTTPException(400, "Upload ID mismatch")

    @staticmethod
    def _target(photo: Photo, upload_id: str) -> _Target:
        return _Target(photo.id, photo.object_key, upload_id, photo.display_name, photo.file_size)

    async def status(self, gallery_id: UUID, owner_id: UUID, photo_id: UUID) -> MultipartStatus:
        await self.db.commit()  # End the shared authentication read.
        async with self.db.begin():
            return _status(await self._locked_photo(gallery_id, owner_id, photo_id))

    async def resume(self, gallery_id: UUID, owner_id: UUID, photo_id: UUID, upload_id: str) -> MultipartURLs:
        await self.db.commit()
        async with self.db.begin():
            photo = await self._locked_photo(gallery_id, owner_id, photo_id)
            state = _status(photo)
            self._check_id(photo, upload_id, state)
            if state == "accepted":
                return MultipartURLs(photo.id, photo.display_name, photo.file_size)
            if state != "pending":
                raise HTTPException(409, "Multipart operation in progress")
            target = self._target(photo, upload_id)
        started = _now()
        try:
            urls = await sign_multipart_parts(self.s3, target.key, target.upload_id, target.size)
        except Exception as exc:
            raise HTTPException(502, "Failed to generate presigned part URLs") from exc
        ttl = timedelta(seconds=VIDEO_PART_PRESIGN_EXPIRY)
        lease = _now() + ttl + timedelta(minutes=15)
        async with self.db.begin():
            photo = await self._locked_photo(gallery_id, owner_id, photo_id)
            state = _status(photo)
            self._check_id(photo, upload_id, state)
            if state == "accepted":
                return MultipartURLs(photo.id, photo.display_name, photo.file_size)
            if state != "pending":
                raise HTTPException(409, "Multipart operation in progress")
            if photo.upload_expires_at is None or photo.upload_expires_at < lease:
                photo.upload_expires_at = lease
            expires_in = max(0, int((started + ttl - _now()).total_seconds()))
            return MultipartURLs(photo.id, photo.display_name, photo.file_size, upload_id, urls, expires_in)

    async def complete(self, gallery_id: UUID, owner_id: UUID, photo_id: UUID, upload_id: str, parts: list[dict[str, Any]]) -> bool:
        return await self._operate(gallery_id, owner_id, photo_id, upload_id, "completing", parts)

    async def abort(self, gallery_id: UUID, owner_id: UUID, photo_id: UUID, upload_id: str) -> None:
        await self._operate(gallery_id, owner_id, photo_id, upload_id, "aborting", [])

    async def _operate(self, gallery_id: UUID, owner_id: UUID, photo_id: UUID, upload_id: str, operation: Operation, parts: list[dict[str, Any]]) -> bool:
        await self.db.commit()
        token = uuid4()
        async with self.db.begin():
            photo = await self._locked_photo(gallery_id, owner_id, photo_id)
            state = _status(photo)
            self._check_id(photo, upload_id, state)
            if state == "accepted":
                if operation == "aborting":
                    raise HTTPException(409, "Multipart upload was already completed")
                return photo.upload_dispatch_at is not None
            if state != "pending":
                raise HTTPException(409, "Multipart operation in progress")
            photo.multipart_operation = operation
            photo.multipart_operation_token = token
            photo.multipart_operation_until = _now() + _OPERATION_LEASE
            target = self._target(photo, upload_id)

        error: Exception | None = None
        observed_size: int | None = None
        storage_settled = False
        try:
            async with asyncio.timeout(_OPERATION_TIMEOUT):
                try:
                    if operation == "completing":
                        await self.s3.complete_multipart_upload(target.key, target.upload_id, parts)
                    else:
                        await self.s3.abort_multipart_upload(target.key, target.upload_id)
                except Exception as exc:
                    if _storage_code(exc) != "NoSuchUpload":
                        raise
                    # The upload may already have been completed before a lost
                    # response. Abort must protect an existing matching source too.
                    verify_source = True
                else:
                    # S3 can successfully assemble a strict subset of the parts.
                    # Never charge unless HEAD confirms the reserved size.
                    verify_source = operation == "completing"
                storage_settled = True
                if verify_source:
                    observed_size = await self._head_size(target.key)
        except TimeoutError as exc:
            if not storage_settled:
                # Do not let the opposite operation race a request still in flight.
                raise HTTPException(503, "Multipart operation outcome is unknown; retry after checking status") from exc
            # HEAD cannot mutate storage. Release the lease for a replay now.
            error = exc
        except Exception as exc:
            error = exc

        accepted_on_storage = error is None and observed_size == target.size
        missing_completion = operation == "completing" and observed_size is None
        wrong_size = observed_size is not None and observed_size != target.size
        terminal = error is None and (missing_completion or wrong_size)
        async with self.db.begin():
            photo = await self._locked_photo(gallery_id, owner_id, photo_id)
            if photo.multipart_operation_token != token or photo.status != PhotoUploadStatus.PENDING:
                raise HTTPException(409, "Multipart operation was superseded")
            photo.multipart_operation = None
            photo.multipart_operation_token = None
            photo.multipart_operation_until = None
            if terminal:
                photo.status = PhotoUploadStatus.FAILED
                await self.users.release_reserved_storage(owner_id, target.size, commit=False)
                await self.queue_abandoned(self.db, photo)
            elif accepted_on_storage and operation == "completing":
                photo.status = PhotoUploadStatus.PROCESSING
                photo.multipart_accepted_id = target.upload_id
                photo.multipart_upload_id = None
                photo.upload_dispatch_at = _now()
                await self.users.finalize_reserved_storage(owner_id, target.size, commit=False)
                return True
            elif error is None and not accepted_on_storage:
                await self.db.delete(photo)
                await self.db.flush()  # Cover FKs precede the owner's quota lock.
                await self.users.release_reserved_storage(owner_id, target.size, commit=False)
                return False

        if terminal:
            raise HTTPException(410, "Multipart source missing or completed with an unexpected size")
        if accepted_on_storage:
            raise HTTPException(409, "Multipart upload was already completed on S3; replay completion")
        action = "complete" if operation == "completing" else "abort"
        raise HTTPException(502, f"Failed to {action} multipart upload on S3") from error

    async def _head_size(self, key: str) -> int | None:
        try:
            metadata = await self.s3.head_object(key)
        except ClientError as exc:
            if _storage_code(exc) in {"404", "NoSuchKey", "NotFound"}:
                return None
            raise
        return int(metadata["ContentLength"])
