import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException

from viewport.filename_utils import sanitize_filename, split_name_and_ext, video_extension
from viewport.models.gallery import MediaType, Photo, PhotoUploadStatus
from viewport.models.user import User
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.multipart_repository import VIDEO_PART_PRESIGN_EXPIRY, VIDEO_PART_SIZE, MultipartRepository, sign_multipart_parts
from viewport.repositories.user_repository import UserRepository
from viewport.s3_service import AsyncS3Client
from viewport.schemas.photo import BatchPresignedUploadItem, BatchPresignedUploadsRequest, BatchPresignedUploadsResponse, PhotoUploadIntentRequest, PresignedUploadData

logger = logging.getLogger(__name__)
MAX_IMAGE_FILE_SIZE = 10 * 1024 * 1024  # 10 MB
MAX_VIDEO_FILE_SIZE = 1500 * 1024 * 1024  # 1500 MB
IMAGE_PRESIGN_EXPIRY = 900
UPLOAD_LEASE_GRACE = timedelta(minutes=15)
IMAGE_CONTENT_TYPES = {"image/jpeg", "image/jpg", "image/png"}


def _is_video(filename: str, content_type: str) -> bool:
    """Return True if the file appears to be a video based on extension or MIME type."""
    return video_extension(filename) is not None or content_type.lower().startswith("video/")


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
        data = PresignedUploadData.model_validate(
            s3_client.generate_presigned_put(
                object_key=object_key,
                content_type=file.content_type,
                content_length=file.file_size,
                expires_in=IMAGE_PRESIGN_EXPIRY,
            )
        )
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
    if photo is None or photo.status == PhotoUploadStatus.FAILED or photo.multipart_operation == "cleaning":
        return _rejected_upload(file, "Upload intent is no longer available")
    if photo.status != PhotoUploadStatus.PENDING:
        return BatchPresignedUploadItem(filename=photo.display_name, file_size=file.file_size, success=True, accepted=True, photo_id=photo.id)
    if signed is None or signed.valid_until <= _upload_now():
        return _rejected_upload(file, "Failed to generate presigned URL")
    if photo.upload_expires_at is None or signed.lease_until > photo.upload_expires_at:
        photo.upload_expires_at = signed.lease_until
    return signed.for_photo(photo)


async def issue_uploads(
    gallery_id: UUID,
    request: BatchPresignedUploadsRequest,
    repo: GalleryRepository,
    user_repo: UserRepository,
    current_user: User,
    s3_client: AsyncS3Client,
) -> BatchPresignedUploadsResponse:
    """Issue credentials without holding connections across signing or multipart storage calls."""
    owner_id = current_user.id
    available = current_user.storage_quota - current_user.storage_used - current_user.storage_reserved
    if not await repo.get_gallery_by_id_and_owner(gallery_id, owner_id):
        raise HTTPException(404, "Gallery not found")
    batch = _UploadBatch(gallery_id, owner_id, request, repo, user_repo, s3_client)
    return await batch.issue(available)


class _UploadBatch:
    """One request's speculative signatures and transactional reservation decisions."""

    def __init__(self, gallery_id: UUID, owner_id: UUID, request: BatchPresignedUploadsRequest, repo: GalleryRepository, user_repo: UserRepository, s3_client: AsyncS3Client) -> None:
        self.gallery_id = gallery_id
        self.owner_id = owner_id
        self.request = request
        self.repo = repo
        self.user_repo = user_repo
        self.s3_client = s3_client
        self.multipart = MultipartRepository(repo, s3_client)
        self.items: dict[int, BatchPresignedUploadItem] = {}
        self.valid: dict[int, MediaType] = {}
        self.keyed: dict[UUID, int] = {}
        self.repeated: dict[int, int] = {}
        self.new_targets: dict[int, tuple[UUID, str]] = {}
        self.image_targets: dict[int, tuple[UUID, str]] = {}
        self.signed: dict[int, _SignedUpload | None] = {}
        self.multipart_uploads: dict[str, tuple[str, datetime]] = {}
        self.collisions: dict[int, tuple[UUID, str]] = {}

    async def issue(self, available: int) -> BatchPresignedUploadsResponse:
        self._validate(available)
        if self.valid:
            await self._prepare_targets()
            self.signed = await self._sign_images(self.image_targets)
            try:
                await self._sign_videos()
                created = await self._reserve()
                for i in created:
                    self.multipart_uploads.pop(self.new_targets[i][1], None)
            finally:
                for object_key, (upload_id, _) in self.multipart_uploads.items():
                    await self.multipart.discard(object_key, upload_id)
            if self.collisions:
                await self._resolve_collisions()
        for i, upload in self.signed.items():
            if upload is not None and self.items[i] is upload.item:
                self.items[i].expires_in = max(0, int((upload.valid_until - _upload_now()).total_seconds()))
        for i, original in self.repeated.items():
            self.items[i] = self.items[original]
        return BatchPresignedUploadsResponse(items=[self.items[i] for i in range(len(self.request.files))])

    def _validate(self, available: int) -> None:
        for index, file in enumerate(self.request.files):
            if "\x00" in file.filename:
                self.items[index] = _rejected_upload(file, "Filename contains a NUL character")
                continue
            if self.request.replay_only and (file.client_upload_id is None or file.content_type not in IMAGE_CONTENT_TYPES):
                self.items[index] = _rejected_upload(file, "Upload intent is no longer available")
                continue
            if file.content_type in IMAGE_CONTENT_TYPES:
                media_type, maximum = MediaType.IMAGE, MAX_IMAGE_FILE_SIZE
            elif _is_video(file.filename, file.content_type):
                media_type, maximum = MediaType.VIDEO, MAX_VIDEO_FILE_SIZE
            else:
                self.items[index] = _rejected_upload(file, "Unsupported file type or content type")
                continue
            if file.client_upload_id is not None and media_type != MediaType.IMAGE:
                self.items[index] = _rejected_upload(file, "Client upload ID is only supported for images")
            elif file.file_size > maximum:
                self.items[index] = _rejected_upload(file, f"{media_type.value.title()} exceeds maximum size of {maximum // (1024 * 1024)} MB")
            else:
                self.valid[index] = media_type

        # Only new legacy items can be counted before locking; keyed replays may
        # succeed even at full quota. Never hold a DB connection during video init.
        unkeyed_bytes = sum(self.request.files[i].file_size for i in self.valid if self.request.files[i].client_upload_id is None)
        if unkeyed_bytes > 0 and unkeyed_bytes > available:
            raise HTTPException(507, "Storage quota exceeded")

        first_by_metadata: dict[tuple[UUID, str, int, str], int] = {}

        for i in tuple(self.valid):
            file = self.request.files[i]
            if (key := file.client_upload_id) is None:
                continue
            self.keyed.setdefault(key, i)
            metadata = (key, file.filename, file.file_size, file.content_type)
            original = first_by_metadata.setdefault(metadata, i)
            if original != i:
                self.repeated[i] = original
                del self.valid[i]

    async def _prepare_targets(self) -> None:
        snapshot = await self.repo.upload_signing_targets(self.gallery_id, list(self.keyed))
        self.filenames = {i: sanitize_filename(self.request.files[i].filename) for i in self.valid}
        for i, kind in self.valid.items():
            key = self.request.files[i].client_upload_id
            if key is not None and key in snapshot:
                target = snapshot[key]
            elif self.request.replay_only or (key is not None and self.keyed[key] != i):
                continue
            else:
                photo_id = uuid4()
                target = (photo_id, f"{self.gallery_id}/{photo_id}{split_name_and_ext(self.filenames[i])[1].lower()}")
                self.new_targets[i] = target
            if kind == MediaType.IMAGE and target is not None:
                self.image_targets[i] = target

    async def _sign_images(self, targets: dict[int, tuple[UUID, str]]) -> dict[int, _SignedUpload | None]:
        if not targets:
            return {}
        return await run_in_threadpool(lambda: {i: _presign_image(self.s3_client, self.request.files[i], photo_id, object_key) for i, (photo_id, object_key) in targets.items()})

    async def _sign_videos(self) -> None:
        for i, media_type in self.valid.items():
            if media_type != MediaType.VIDEO:
                continue
            photo_id, object_key = self.new_targets[i]
            file = self.request.files[i]
            try:
                upload_id, lease = await self.multipart.initialize(object_key, file.content_type)
            except Exception:
                logger.warning("Failed to initiate multipart upload for %s", object_key, exc_info=True)
                self.items[i] = _rejected_upload(file, "Failed to initiate multipart upload")
                continue
            self.multipart_uploads[object_key] = (upload_id, lease)
            try:
                started = _upload_now()
                urls = await sign_multipart_parts(self.s3_client, object_key, upload_id, file.file_size)
            except Exception:
                logger.warning("Failed to sign multipart upload for %s", object_key, exc_info=True)
                del self.multipart_uploads[object_key]
                await self.multipart.discard(object_key, upload_id)
                self.items[i] = _rejected_upload(file, "Failed to generate presigned part URLs")
                continue
            item = BatchPresignedUploadItem(
                filename=self.filenames[i],
                file_size=file.file_size,
                success=True,
                photo_id=photo_id,
                upload_mode="multipart",
                upload_id=upload_id,
                part_size=VIDEO_PART_SIZE,
                presigned_urls=urls,
                expected_total_size=file.file_size,
            )
            self.signed[i] = _signed_upload(item, started, VIDEO_PART_PRESIGN_EXPIRY)

    async def _reserve(self) -> list[int]:
        async with self.repo.db.begin():
            if not await self.repo.lock_upload_gallery(self.gallery_id, self.owner_id):
                raise HTTPException(404, "Gallery not found")
            intents = await self.repo.get_upload_intents(self.gallery_id, list(self.keyed))
            now = _upload_now()
            claimed = await self.repo.claim_upload_intents(
                self.gallery_id,
                {
                    key: self.request.files[i]
                    for key, i in self.keyed.items()
                    if not self.request.replay_only and key not in intents and (upload := self.signed.get(i)) is not None and upload.valid_until > now
                },
            )
            # A competing insert can win only after the first read. Fetch just
            # those keys again, without locking any established intent rows.
            missing = [key for key in self.keyed if key not in intents and key not in claimed]
            intents.update(await self.repo.get_upload_intents(self.gallery_id, missing))
            existing = await self.repo.lock_upload_photos(self.gallery_id, [intent.photo_id for intent in intents.values() if intent.photo_id is not None])
            new_indices: list[int] = []
            for i in self.valid:
                file = self.request.files[i]
                key = file.client_upload_id
                upload = self.signed.get(i)
                intent = intents.get(key) if key is not None else None
                if intent is not None:
                    if not _matches_upload(file, intent.filename, intent.file_size, intent.content_type):
                        self.items[i] = _rejected_upload(file, "Upload intent metadata does not match")
                        continue
                    photo = existing.get(intent.photo_id) if intent.photo_id is not None else None
                    if photo is not None and photo.status == PhotoUploadStatus.PENDING and photo.multipart_operation != "cleaning" and self.image_targets.get(i) != (photo.id, photo.object_key):
                        self.collisions[i] = (photo.id, photo.object_key)
                    else:
                        self.items[i] = _replay_upload(file, photo, upload)
                elif self.request.replay_only:
                    self.items[i] = _rejected_upload(file, "Upload intent is no longer available")
                elif key is not None and self.keyed[key] != i:
                    self.items[i] = _rejected_upload(file, "Upload intent metadata does not match")
                elif upload is not None and upload.valid_until > now and (key is None or key in claimed):
                    new_indices.append(i)
                elif i not in self.items:
                    self.items[i] = _rejected_upload(file, "Failed to generate presigned URL")

            if new_indices:
                if not await self.user_repo.reserve_storage(self.owner_id, sum(self.request.files[i].file_size for i in new_indices)):
                    raise HTTPException(507, "Storage quota exceeded")
                photos = await self.repo.create_photos_batch(
                    [
                        {
                            "id": self.new_targets[i][0],
                            "gallery_id": self.gallery_id,
                            "object_key": self.new_targets[i][1],
                            "thumbnail_object_key": self.new_targets[i][1],
                            "display_name": self.filenames[i],
                            "file_size": self.request.files[i].file_size,
                            "status": PhotoUploadStatus.PENDING,
                            "media_type": self.valid[i].value,
                            "source_content_type": self.request.files[i].content_type,
                            "multipart_upload_id": upload.item.upload_id,
                            "upload_expires_at": upload.lease_until,
                        }
                        for i in new_indices
                        if (upload := self.signed[i]) is not None
                    ]
                )
                by_id = {photo.id: photo for photo in photos}
                for i in new_indices:
                    photo = by_id[self.new_targets[i][0]]
                    upload = self.signed[i]
                    assert upload is not None
                    self.items[i] = upload.for_photo(photo)
                    key = self.request.files[i].client_upload_id
                    if key is not None:
                        claimed[key].photo_id = photo.id
                await self.multipart.hand_off({self.new_targets[i][1]: self.multipart_uploads[self.new_targets[i][1]][1] for i in new_indices if self.valid[i] == MediaType.VIDEO})
        return new_indices

    async def _resolve_collisions(self) -> None:
        self.signed.update(await self._sign_images(self.collisions))
        async with self.repo.db.begin():
            if await self.repo.lock_upload_gallery(self.gallery_id, self.owner_id):
                winning = await self.repo.lock_upload_photos(self.gallery_id, [photo_id for photo_id, _ in self.collisions.values()])
            else:
                winning = {}
            # The winning key cannot be rebound, even if its photo disappears.
            for i, (photo_id, _) in self.collisions.items():
                self.items[i] = _replay_upload(self.request.files[i], winning.get(photo_id), self.signed[i])
