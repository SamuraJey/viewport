from uuid import UUID

from sqlalchemy import delete, insert, select
from sqlalchemy.ext.asyncio import AsyncSession

from viewport.models import AccountCleanup, Gallery, User


async def delete_account(db: AsyncSession, user_id: UUID, *, expected_email: str, expected_password_hash: str | None = None) -> bool:
    """Stage the purge and deletion together; the caller commits any audit event too."""
    target = select(User.id).where(User.id == user_id, User.email == expected_email)
    if expected_password_hash is not None:
        target = target.where(User.password_hash == expected_password_hash)
    # Block new gallery FK references before snapshotting even soft-deleted prefixes.
    if await db.scalar(target.with_for_update()) is None:
        return False
    await db.execute(insert(AccountCleanup).from_select([AccountCleanup.gallery_id], select(Gallery.id).where(Gallery.owner_id == user_id)))
    await db.execute(delete(User).where(User.id == user_id))
    return True
