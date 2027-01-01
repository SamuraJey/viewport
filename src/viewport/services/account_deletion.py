import logging
from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from viewport.background_tasks import delete_gallery_data_task
from viewport.models import AccountCleanup, Gallery, User

logger = logging.getLogger(__name__)


async def enqueue_gallery_cleanup(db: AsyncSession, gallery_ids: Sequence[UUID]) -> None:
    if gallery_ids:
        stmt = insert(AccountCleanup).values([{"gallery_id": gallery_id} for gallery_id in gallery_ids])
        await db.execute(stmt.on_conflict_do_nothing())


def trigger_gallery_cleanup(gallery_ids: Sequence[UUID]) -> None:
    """The committed queue is authoritative. Beat recovers failed publishes."""
    for gallery_id in gallery_ids:
        try:
            delete_gallery_data_task.delay(str(gallery_id))
        except Exception:
            logger.warning("Gallery cleanup dispatch failed; Beat will retry", exc_info=True)
            return


async def delete_account(db: AsyncSession, user_id: UUID, *, expected_email: str, expected_password_hash: str | None = None) -> bool:
    """Stage the purge and deletion together; the caller commits any audit event too."""
    target = select(User.id).where(User.id == user_id, User.email == expected_email)
    if expected_password_hash is not None:
        target = target.where(User.password_hash == expected_password_hash)
    # Block new gallery FK references before snapshotting even soft-deleted prefixes.
    if await db.scalar(target.with_for_update()) is None:
        return False
    # Do not hold queue rows while waiting for gallery locks in the cascade.
    gallery_ids = (await db.scalars(select(Gallery.id).where(Gallery.owner_id == user_id))).all()
    await db.execute(delete(User).where(User.id == user_id))
    await enqueue_gallery_cleanup(db, gallery_ids)
    return True
