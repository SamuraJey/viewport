import logging
from collections.abc import Sequence
from itertools import batched
from uuid import UUID

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from viewport.background_tasks import delete_gallery_data_task
from viewport.models import AccountCleanup, Gallery, Photo, Project, User

logger = logging.getLogger(__name__)


async def enqueue_gallery_cleanup(db: AsyncSession, gallery_ids: Sequence[UUID]) -> None:
    for batch in batched(gallery_ids, 1000, strict=False):
        stmt = insert(AccountCleanup).values([{"gallery_id": gallery_id} for gallery_id in batch])
        await db.execute(stmt.on_conflict_do_nothing())


def trigger_gallery_cleanup(gallery_ids: Sequence[UUID]) -> None:
    """The committed queue is authoritative. Beat recovers failed publishes."""
    for gallery_id in gallery_ids:
        try:
            delete_gallery_data_task.delay(str(gallery_id))
        except Exception:
            logger.warning("Gallery cleanup dispatch failed; Beat will retry", exc_info=True)
            return


async def lock_account_for_deletion(db: AsyncSession, user_id: UUID, *, actor: UUID | None = None) -> dict[UUID, User]:
    """Lock the cascade in upload order, without materializing the owner's photos."""
    galleries = select(Gallery.id).where(Gallery.owner_id == user_id)
    projects = select(Project.id).where(Project.owner_id == user_id)
    photos = select(Photo.id).where(Photo.gallery_id.in_(galleries))
    users = select(User).where(User.id.in_((actor, user_id)) if actor else User.id == user_id).order_by(User.id).with_for_update().execution_options(populate_existing=True)
    while True:
        gallery_count = await db.scalar(select(func.count()).select_from(galleries.order_by(Gallery.id).with_for_update().subquery()))
        await db.execute(select(func.count()).select_from(photos.order_by(Photo.id).with_for_update().subquery()))
        project_count = await db.scalar(select(func.count()).select_from(projects.order_by(Project.id).with_for_update().subquery()))
        locked = {user.id: user for user in await db.scalars(users)}
        # A new gallery or project could have committed before the owner's FK
        # lock. Restart in order, never waiting on new children under User.
        if user_id not in locked or (
            gallery_count == await db.scalar(select(func.count()).select_from(galleries.subquery())) and project_count == await db.scalar(select(func.count()).select_from(projects.subquery()))
        ):
            return locked
        await db.rollback()


async def delete_account(db: AsyncSession, user_id: UUID) -> None:
    """Stage every prefix and the locked owner's cascade in the caller's transaction."""
    galleries = select(Gallery.id).where(Gallery.owner_id == user_id)
    stmt = insert(AccountCleanup).from_select([AccountCleanup.gallery_id], galleries)
    await db.execute(stmt.on_conflict_do_nothing())
    await db.execute(delete(User).where(User.id == user_id))
