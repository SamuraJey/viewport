import uuid

from sqlalchemy import Select, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError

from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus
from viewport.models.user import User
from viewport.repositories.base_repository import BaseRepository

CHARGED = (PhotoUploadStatus.SUCCESSFUL, PhotoUploadStatus.PROCESSING)


def storage_by_owner() -> Select:
    # Deleted galleries remain charged until their worker releases the bytes.
    return (
        select(
            Gallery.owner_id,
            func.sum(Photo.file_size).filter(Photo.status.in_(CHARGED)).label("used"),
            func.sum(Photo.file_size).filter(Photo.status == PhotoUploadStatus.PENDING).label("held"),
            func.bool_or(Gallery.is_deleted).label("deleting"),
        )
        .select_from(Gallery)
        .outerjoin(Gallery.photos)
        .group_by(Gallery.owner_id)
    )


class UserRepository(BaseRepository):
    async def create_user_if_absent(self, email: str, password_hash: str) -> None:
        stmt = insert(User).values(email=email, password_hash=password_hash).on_conflict_do_nothing(index_elements=[User.email])
        await self.db.execute(stmt)
        await self.db.commit()

    async def get_user_by_email(self, email: str) -> User | None:
        stmt = select(User).where(User.email == email)
        user = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(user)

    async def get_user_by_id(self, user_id: uuid.UUID) -> User | None:
        stmt = select(User).where(User.id == user_id)
        user = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(user)

    async def get_user_password_hash(self, user_id: uuid.UUID) -> str | None:
        """Read the current password hash without ending the caller's transaction."""
        stmt = select(User.password_hash).where(User.id == user_id)
        return (await self.db.execute(stmt)).scalar_one_or_none()

    async def update_user_display_name(self, user_id: uuid.UUID, display_name: str | None) -> User | None:
        user = await self.get_user_by_id(user_id)
        if not user:
            return None
        user.display_name = display_name
        self.db.add(user)
        try:
            await self.db.commit()
            await self.db.refresh(user)
        except IntegrityError:
            await self.db.rollback()
            raise
        return user

    async def update_user_password(
        self,
        user_id: uuid.UUID,
        password_hash: str,
        *,
        commit: bool = True,
        lock_for_update: bool = False,
    ) -> User | None:
        stmt = select(User).where(User.id == user_id)
        if lock_for_update:
            stmt = stmt.with_for_update()
        user = (await self.db.execute(stmt)).scalar_one_or_none()
        if not user:
            return None
        user.password_hash = password_hash
        self.db.add(user)
        try:
            if commit:
                await self.db.commit()
                await self.db.refresh(user)
        except IntegrityError:
            await self.db.rollback()
            raise
        return user

    async def reserve_storage(self, user_id: uuid.UUID, bytes_to_reserve: int) -> bool:
        """Reserve capacity in the caller's transaction with the pending photo inserts."""
        if bytes_to_reserve <= 0:
            return True

        stmt = (
            update(User)
            .where(
                User.id == user_id,
                (User.storage_quota - User.storage_used - User.storage_reserved) >= bytes_to_reserve,
            )
            .values(storage_reserved=User.storage_reserved + bytes_to_reserve)
            .returning(User.id)
        )
        result = await self.db.execute(stmt)
        return result.scalar_one_or_none() is not None

    async def release_reserved_storage(self, user_id: uuid.UUID, bytes_to_release: int, commit: bool = True) -> None:
        if bytes_to_release <= 0:
            return

        stmt = update(User).where(User.id == user_id).values(storage_reserved=func.greatest(User.storage_reserved - bytes_to_release, 0))
        await self.db.execute(stmt)
        if commit:
            await self.db.commit()

    async def finalize_reserved_storage(self, user_id: uuid.UUID, bytes_to_finalize: int, commit: bool = True) -> None:
        if bytes_to_finalize <= 0:
            return

        stmt = (
            update(User)
            .where(User.id == user_id)
            .values(
                storage_reserved=func.greatest(User.storage_reserved - bytes_to_finalize, 0),
                storage_used=User.storage_used + bytes_to_finalize,
            )
        )
        await self.db.execute(stmt)
        if commit:
            await self.db.commit()

    async def finalize_and_release_reserved_storage(self, user_id: uuid.UUID, bytes_to_finalize: int, bytes_to_release: int, commit: bool = True) -> None:
        if bytes_to_finalize <= 0 and bytes_to_release <= 0:
            return

        total_reserved_delta = bytes_to_finalize + bytes_to_release
        stmt = (
            update(User)
            .where(User.id == user_id)
            .values(
                storage_reserved=func.greatest(User.storage_reserved - total_reserved_delta, 0),
                storage_used=User.storage_used + bytes_to_finalize,
            )
        )
        await self.db.execute(stmt)
        if commit:
            await self.db.commit()

    async def decrement_storage_used(self, user_id: uuid.UUID, bytes_to_decrement: int, commit: bool = True) -> None:
        if bytes_to_decrement <= 0:
            return

        stmt = update(User).where(User.id == user_id).values(storage_used=func.greatest(User.storage_used - bytes_to_decrement, 0))
        await self.db.execute(stmt)
        if commit:
            await self.db.commit()

    async def recalculate_storage(self, user_id: uuid.UUID) -> User | None:
        stmt = select(User).where(User.id == user_id).with_for_update().execution_options(populate_existing=True)
        user = (await self.db.execute(stmt)).scalar_one_or_none()
        if not user:
            return None

        totals = (await self.db.execute(storage_by_owner().where(Gallery.owner_id == user_id))).one_or_none()
        if not totals or not totals.deleting:
            user.storage_used = int(totals.used or 0) if totals else 0
            user.storage_reserved = int(totals.held or 0) if totals else 0
        await self.db.commit()
        await self.db.refresh(user)
        return user
