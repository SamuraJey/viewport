import logging
from collections.abc import Collection
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from itertools import batched
from time import monotonic
from uuid import UUID

from sqlalchemy import select, update
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from viewport.background_tasks import create_thumbnails_batch_task, process_videos_batch_task
from viewport.celery_app import celery_app
from viewport.models.db import get_session_maker
from viewport.models.gallery import Gallery, MediaType, Photo, PhotoUploadStatus
from viewport.task_utils import task_db_session
from viewport.thumbnail_tasks import THUMBNAIL_TASK_BATCH_SIZE, ThumbnailTaskItem

logger = logging.getLogger(__name__)
_RETRY_SECONDS = 5
_CLAIM_SECONDS = 30
_PUBLISH_SECONDS = 5
_CLAIM_LIMIT = 100


@dataclass(frozen=True, slots=True)
class _UploadWork:
    photo_id: UUID
    object_key: str
    kind: str


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _claim_uploads(db: Session, photo_ids: Collection[UUID] | None = None) -> tuple[datetime, list[_UploadWork]]:
    now = _now()
    lease = now + timedelta(seconds=_CLAIM_SECONDS)
    stmt = (
        select(Photo.id, Photo.object_key, Photo.media_type)
        .join(Photo.gallery)
        .where(Photo.upload_dispatch_at <= now, Photo.status == PhotoUploadStatus.PROCESSING, Photo.processing_attempt.is_(None), Gallery.is_deleted.is_(False))
        .order_by(Photo.upload_dispatch_at, Photo.id)
        .limit(_CLAIM_LIMIT)
        .with_for_update(of=Photo, skip_locked=True)
    )
    if photo_ids is not None:
        stmt = stmt.where(Photo.id.in_(photo_ids))
    work = [_UploadWork(*row) for row in db.execute(stmt)]
    if work:
        db.execute(update(Photo).where(Photo.id.in_([item.photo_id for item in work])).values(upload_dispatch_at=lease))
    return lease, work


def _publish_uploads(work: list[_UploadWork]) -> set[UUID]:
    accepted: set[UUID] = set()
    deadline = monotonic() + _PUBLISH_SECONDS
    # A bounded producer connection, independent of the worker's broker settings.
    with celery_app.connection_for_write(connect_timeout=2, transport_options={"socket_connect_timeout": 2, "socket_timeout": 2, "retry_on_timeout": False}) as connection:
        for kind, worker, size in (
            (MediaType.IMAGE, create_thumbnails_batch_task, THUMBNAIL_TASK_BATCH_SIZE),
            (MediaType.VIDEO, process_videos_batch_task, 1),
        ):
            for batch in batched((item for item in work if item.kind == kind), size, strict=False):
                if monotonic() >= deadline:
                    return accepted
                payload = [ThumbnailTaskItem(item.photo_id, item.object_key).to_payload() for item in batch]
                try:
                    worker.apply_async(args=[payload], connection=connection, retry=False, ignore_result=True)
                except Exception:
                    logger.warning("Upload dispatch not acknowledged by broker", exc_info=True)
                    return accepted
                accepted.update(item.photo_id for item in batch)
    return accepted


def _acknowledge_uploads(db: Session, lease: datetime, work: list[_UploadWork], sent: set[UUID]) -> None:
    ids = [item.photo_id for item in work]
    # Match our lease so a stale publisher cannot clear a newer claim. Take
    # photo locks in the same order as upload mutations and worker results.
    current = set(db.scalars(select(Photo.id).where(Photo.id.in_(ids), Photo.upload_dispatch_at == lease).order_by(Photo.id).with_for_update()))
    accepted = current & sent
    if accepted:
        db.execute(update(Photo).where(Photo.id.in_(accepted)).values(upload_dispatch_at=None))
    pending = current - sent
    if pending:
        retry_at = _now() + timedelta(seconds=_RETRY_SECONDS)
        db.execute(update(Photo).where(Photo.id.in_(pending)).values(upload_dispatch_at=retry_at))


async def dispatch_accepted_uploads(photo_ids: tuple[UUID, ...]) -> None:
    """Best-effort post-response nudge; Beat recovers anything left unacknowledged."""
    try:
        sessions = get_session_maker()
        async with sessions.begin() as db:
            lease, work = await db.run_sync(_claim_uploads, photo_ids)
        if work:
            sent = await run_in_threadpool(_publish_uploads, work)
            async with sessions.begin() as db:
                await db.run_sync(_acknowledge_uploads, lease, work, sent)
    except Exception:
        logger.exception("Post-response upload dispatch failed; recovery will retry")


@celery_app.task(name="recover_upload_dispatch", ignore_result=True)
def recover_upload_dispatch_task() -> int:
    """Recover one bounded batch of committed work, including expired claims."""
    with task_db_session() as db:
        lease, work = _claim_uploads(db)
    if not work:
        return 0
    sent = _publish_uploads(work)
    with task_db_session() as db:
        _acknowledge_uploads(db, lease, work, sent)
    return len(sent)
