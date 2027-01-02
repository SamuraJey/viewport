from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from botocore.exceptions import BotoCoreError, ClientError
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import FormData
from starlette.exceptions import HTTPException

from viewport.admin.operations import STALE, expect
from viewport.background_tasks import publish_media_retry
from viewport.dependencies import get_s3_client_instance
from viewport.models import AdminEvent, Gallery, Photo, User
from viewport.models.gallery import PhotoUploadStatus as Status
from viewport.rotation_tasks import rotate_photo_task


def retry_action(photo: Photo, now: datetime) -> str | None:
    if photo.multipart_operation == "cleaning":
        return None
    if photo.status == Status.SUCCESSFUL and photo.media_type == "image" and photo.rotation_status == "failed":
        return "rotate"
    if photo.multipart_upload_id:
        return None
    if photo.status == Status.PROCESSING and photo.uploaded_at < now - timedelta(hours=1):
        return "retry"
    # Only confirmed worker failures, never failed PUTs or rejected/removed originals.
    if photo.status == Status.FAILED and photo.processing_error in {"S3 read failed", "S3 download failed", "Processing failed", "Video processing failed", "File not found in S3"}:
        return "retry"
    return None


def media_version(photo: Photo) -> str:
    version = f"{int(photo.status)}:{photo.rotation_revision}:{photo.rotation_status}"
    return f"{version}:{photo.processing_attempt}" if photo.processing_attempt else version


async def object_state(key: str, size: int | None = None) -> str:
    try:
        head = await get_s3_client_instance().head_object(key)
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}:
            return "Не найден"
        return "Ошибка хранилища"
    except BotoCoreError, OSError:
        return "Ошибка соединения"
    return "Размер отличается" if size is not None and head.get("ContentLength") != size else "Доступен"


async def recover(db: AsyncSession, actor: UUID, target: UUID, action: str, form: FormData) -> None:
    now = datetime.now(UTC).replace(tzinfo=None)
    snapshot = (await db.execute(select(Photo.object_key, Photo.file_size, Photo.gallery_id).where(Photo.id == target))).one_or_none()
    if not snapshot:
        raise HTTPException(404, "Файл не найден")
    await db.rollback()  # Never keep a transaction open across S3 or broker calls.
    if await object_state(snapshot.object_key, snapshot.file_size) != "Доступен":
        raise HTTPException(409, "Оригинал не удалось подтвердить. Проверьте хранилище или загрузите файл заново.")
    gallery = await db.get(Gallery, snapshot.gallery_id, with_for_update=True)
    photo = await db.get(Photo, target, with_for_update=True)
    if not gallery or gallery.is_deleted or not photo or photo.gallery_id != gallery.id or photo.object_key != snapshot.object_key or retry_action(photo, now) != action:
        raise HTTPException(409, STALE)
    expect(form, media_version(photo))
    owner, revision, kind = gallery.owner_id, photo.rotation_revision, photo.media_type
    previous = await db.scalar(select(AdminEvent.id).where(AdminEvent.target_id == target, AdminEvent.action == action, AdminEvent.created_at > datetime.now(UTC) - timedelta(minutes=5)).limit(1))
    if previous:
        raise HTTPException(409, "Задача уже отправлялась. Подождите пять минут перед повтором.")
    event = AdminEvent(actor_id=actor, owner_id=owner, target_id=target, action=action, before=Status(photo.status).name, after="Запрошена обработка")
    if action == "rotate":
        event.before, event.after = "Ошибка поворота", f"Запрошена версия {revision}"
        photo.rotation_status, photo.rotation_error, photo.rotation_updated_at = "pending", None, now
    elif photo.status == Status.FAILED:
        user = await db.get(User, owner, with_for_update=True)
        if not user or user.storage_used + user.storage_reserved + photo.file_size > user.storage_quota:
            raise HTTPException(409, "Для повторной обработки не хватает квоты.")
        user.storage_used += photo.file_size
        photo.status, photo.processing_error = Status.PROCESSING, None
    if action == "retry":
        photo.processing_attempt = uuid4()
        photo.upload_dispatch_at = None  # This attempt supersedes the original upload.
        photo.retry_dispatch_at = now
    attempt = photo.processing_attempt
    db.add(event)
    await db.commit()
    try:
        if action == "rotate":
            await run_in_threadpool(rotate_photo_task.delay, str(target), revision)
        else:
            assert attempt is not None
            await run_in_threadpool(publish_media_retry, target, snapshot.object_key, kind, attempt)
    except Exception as exc:
        # Publishing is not transactional. Keep the charged PROCESSING row retryable, not FAILED (subject to cleanup).
        db.add(AdminEvent(actor_id=actor, owner_id=owner, target_id=target, action="enqueue_error", before=action, after="Нет подтверждения очереди"))
        await db.commit()
        raise HTTPException(503, "Очередь не подтвердила приём. Состояние сохранено. Проверьте воркер перед повтором.") from exc
    if action == "retry":
        await db.execute(update(Photo).where(Photo.id == target, Photo.processing_attempt == attempt).values(retry_dispatch_at=None))
