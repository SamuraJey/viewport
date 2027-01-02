import uuid
from datetime import UTC, date, datetime, timedelta

from sqlalchemy import asc, desc, func, insert, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from viewport.filename_utils import sanitize_filename, split_name_and_ext
from viewport.models.gallery import Gallery, MediaType, Photo, PhotoUploadIntent, PhotoUploadStatus, ProjectVisibility
from viewport.models.project import Project
from viewport.models.sharelink import ShareLink, ShareScopeType
from viewport.photo_rotation import ROTATION_PENDING_STATUSES
from viewport.repositories.base_repository import BaseRepository
from viewport.repositories.gallery_stats import GalleryPhotoStats, gallery_photo_stats_stmt, gallery_photo_total_size_stmt, public_media_ready
from viewport.repositories.photo_query_helpers import build_photo_order_clauses
from viewport.repositories.query_utils import LIKE_ESCAPE_CHAR as DEFAULT_LIKE_ESCAPE_CHAR
from viewport.repositories.query_utils import escape_like_term, literal_like_pattern
from viewport.repositories.user_repository import UserRepository
from viewport.s3_service import AsyncS3Client
from viewport.schemas.gallery import CoverDisplayOption, GalleryListSortBy, GalleryPhotoSortBy, PhotoSpacing, PublicColorScheme, SortOrder, TitleFont, TitlePosition
from viewport.schemas.gallery import ProjectVisibility as ProjectVisibilitySchema
from viewport.schemas.photo import PhotoRotationRequest, PhotoUploadIntentRequest
from viewport.services.account_deletion import enqueue_gallery_cleanup


class ProjectDeletedError(Exception):
    """The target project disappeared before its membership could be changed."""


async def lock_project_galleries(db: AsyncSession, owner_id: uuid.UUID, project_ids: set[uuid.UUID], *, gallery_id: uuid.UUID | None = None) -> list[Gallery]:
    """Lock source and destination together, in UUID order, before any writes."""
    members = select(Gallery).where(Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False), or_(Gallery.project_id.in_(project_ids), Gallery.id == gallery_id))
    parents = select(Project.id).where(Project.id.in_(project_ids), Project.owner_id == owner_id, Project.is_deleted.is_(False))
    while True:
        rows = (await db.scalars(members.order_by(Gallery.id).with_for_update().execution_options(populate_existing=True))).all()
        locked = (await db.scalars(parents.order_by(Project.id).with_for_update())).all()
        if len(locked) != len(project_ids):
            await db.rollback()
            raise ProjectDeletedError
        # A new gallery may have entered the project before the parent lock.
        # Restart instead of waiting for that gallery under the parent lock.
        if len(rows) == await db.scalar(select(func.count()).select_from(members.subquery())):
            return sorted(rows, key=lambda row: (row.project_position, row.created_at, row.id))
        await db.rollback()


class GalleryRepository(BaseRepository):
    LIKE_ESCAPE_CHAR = DEFAULT_LIKE_ESCAPE_CHAR

    async def pending_rotation_count(self, gallery_id: uuid.UUID) -> int:
        count = await self.db.scalar(select(func.count(Photo.id)).where(Photo.gallery_id == gallery_id, Photo.rotation_status.in_(ROTATION_PENDING_STATUSES)))
        return await self._finish_read(int(count or 0))

    async def request_photo_rotations(self, gallery_id: uuid.UUID, owner_id: uuid.UUID, request: PhotoRotationRequest) -> list[tuple[uuid.UUID, Photo | None, str | None]]:
        gallery = await self.db.scalar(select(Gallery).where(Gallery.id == gallery_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False)).with_for_update())
        if gallery is None:
            raise ValueError("Gallery not found")
        rows = (await self.db.scalars(select(Photo).where(Photo.gallery_id == gallery_id, Photo.id.in_([item.photo_id for item in request.items])).order_by(Photo.id).with_for_update())).all()
        photos = {photo.id: photo for photo in rows}
        results: list[tuple[uuid.UUID, Photo | None, str | None]] = []
        for item in request.items:
            photo = photos.get(item.photo_id)
            error = None
            if photo is None or photo.multipart_operation == "cleaning":
                error = "not_found"
            elif photo.media_type != MediaType.IMAGE or photo.status != PhotoUploadStatus.SUCCESSFUL:
                error = "not_ready"
            elif photo.rotation_revision != item.expected_revision:
                error = "conflict"
            else:
                photo.requested_rotation = item.rotation
                photo.rotation_revision += 1
                photo.rotation_status = "pending"
                photo.rotation_error = None
                photo.rotation_updated_at = datetime.now(UTC).replace(tzinfo=None)
            results.append((item.photo_id, photo, error))
        await self.db.commit()
        return results

    @classmethod
    def _escape_like_term(cls, value: str) -> str:
        """Escape SQL LIKE wildcards so search behaves as a literal substring match."""
        return escape_like_term(value, cls.LIKE_ESCAPE_CHAR)

    @staticmethod
    def _build_photo_filters(gallery_id: uuid.UUID, search: str | None = None):
        filters = [Photo.gallery_id == gallery_id, Gallery.is_deleted.is_(False)]
        if search:
            filters.append(Photo.display_name.ilike(literal_like_pattern(search, GalleryRepository.LIKE_ESCAPE_CHAR), escape=GalleryRepository.LIKE_ESCAPE_CHAR))
        return filters

    @staticmethod
    def _build_cover_photo_filters(gallery_id: uuid.UUID, photo_id: uuid.UUID):
        return (
            Photo.id == photo_id,
            Photo.gallery_id == gallery_id,
            Photo.status == PhotoUploadStatus.SUCCESSFUL,
            Photo.multipart_operation.is_distinct_from("cleaning"),
            Photo.thumbnail_object_key.is_not(None),
            or_(
                Photo.media_type != MediaType.VIDEO.value,
                Photo.playback_object_key.is_not(None),
            ),
        )

    @staticmethod
    def _build_gallery_order_clauses(
        sort_by: GalleryListSortBy,
        order: SortOrder,
        *,
        photo_count_column=None,
        total_size_column=None,
    ):
        order_fn = asc if order == SortOrder.ASC else desc

        if sort_by == GalleryListSortBy.NAME:
            return [order_fn(func.lower(Gallery.name)), order_fn(Gallery.created_at), order_fn(Gallery.id)]

        if sort_by == GalleryListSortBy.SHOOTING_DATE:
            return [order_fn(Gallery.shooting_date), order_fn(Gallery.created_at), order_fn(Gallery.id)]

        if sort_by == GalleryListSortBy.PHOTO_COUNT and photo_count_column is not None:
            return [order_fn(func.coalesce(photo_count_column, 0)), order_fn(Gallery.created_at), order_fn(Gallery.id)]

        if sort_by == GalleryListSortBy.TOTAL_SIZE_BYTES and total_size_column is not None:
            return [order_fn(func.coalesce(total_size_column, 0)), order_fn(Gallery.created_at), order_fn(Gallery.id)]

        return [order_fn(Gallery.created_at), order_fn(Gallery.id)]

    async def _make_unique_display_name(self, gallery_id: uuid.UUID, desired_name: str, exclude_photo_id: uuid.UUID | None = None) -> str:
        # Get all occupied names in case-insensitive way for this gallery
        stmt = select(Photo.display_name).join(Photo.gallery).where(Photo.gallery_id == gallery_id, Gallery.is_deleted.is_(False))
        if exclude_photo_id is not None:
            stmt = stmt.where(Photo.id != exclude_photo_id)

        # Store names in a lowercase set for fast case-insensitive lookup
        occupied_names_lower = {name.lower() for name in (await self.db.execute(stmt)).scalars().all() if name}

        candidate = desired_name
        stem, suffix = split_name_and_ext(candidate)

        counter = 1
        while candidate.lower() in occupied_names_lower:
            candidate = f"{stem} ({counter}){suffix}"
            counter += 1

        return candidate

    @staticmethod
    def _bound_project_index(target_index: int | None, length: int) -> int:
        if target_index is None:
            return length
        return max(0, min(target_index, length))

    @staticmethod
    def _reindex_project_galleries(galleries: list[Gallery]) -> None:
        for index, gallery in enumerate(galleries):
            gallery.project_position = index

    async def _get_project_galleries_for_update(self, project_id: uuid.UUID, owner_id: uuid.UUID) -> list[Gallery]:
        return await lock_project_galleries(self.db, owner_id, {project_id})

    async def reorder_project_galleries(
        self,
        project_id: uuid.UUID,
        owner_id: uuid.UUID,
        ordered_gallery_ids: list[uuid.UUID],
    ) -> list[Gallery]:
        galleries = await self._get_project_galleries_for_update(project_id, owner_id)
        expected_ids = {gallery.id for gallery in galleries}
        requested_ids = set(ordered_gallery_ids)
        if len(ordered_gallery_ids) != len(requested_ids):
            raise ValueError("Gallery ids must be unique")
        if requested_ids != expected_ids:
            raise ValueError("Gallery ids must exactly match the project's galleries")

        galleries_by_id = {gallery.id: gallery for gallery in galleries}
        reordered_galleries = [galleries_by_id[gallery_id] for gallery_id in ordered_gallery_ids]
        self._reindex_project_galleries(reordered_galleries)
        await self.db.commit()
        return reordered_galleries

    async def create_gallery(
        self,
        owner_id: uuid.UUID,
        name: str,
        shooting_date: date | None = None,
        public_sort_by: GalleryPhotoSortBy = GalleryPhotoSortBy.ORIGINAL_FILENAME,
        public_sort_order: SortOrder = SortOrder.ASC,
        project_id: uuid.UUID | None = None,
        project_position: int | None = None,
        project_visibility: ProjectVisibility | ProjectVisibilitySchema = ProjectVisibility.LISTED,
    ) -> Gallery:
        gallery = Gallery(
            id=uuid.uuid4(),
            owner_id=owner_id,
            project_id=project_id,
            project_position=0,
            project_visibility=project_visibility.value,
            name=name,
            shooting_date=shooting_date or datetime.now(UTC).date(),
            public_sort_by=public_sort_by.value,
            public_sort_order=public_sort_order.value,
        )

        if project_id is not None:
            project_galleries = await self._get_project_galleries_for_update(project_id, owner_id)
            insert_index = self._bound_project_index(project_position, len(project_galleries))
            project_galleries.insert(insert_index, gallery)
            self._reindex_project_galleries(project_galleries)

        self.db.add(gallery)
        await self.db.commit()
        await self.db.refresh(gallery)
        return gallery

    async def get_galleries_by_owner(
        self,
        owner_id: uuid.UUID,
        page: int,
        size: int,
        search: str | None = None,
        sort_by: GalleryListSortBy = GalleryListSortBy.CREATED_AT,
        order: SortOrder = SortOrder.DESC,
        standalone_only: bool = False,
        project_id: uuid.UUID | None = None,
    ) -> tuple[list[Gallery], int | None]:
        filters = [Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False)]
        if standalone_only:
            filters.append(Gallery.project_id.is_(None))
        if project_id is not None:
            filters.append(Gallery.project_id == project_id)
        if search:
            filters.append(Gallery.name.ilike(literal_like_pattern(search, self.LIKE_ESCAPE_CHAR), escape=self.LIKE_ESCAPE_CHAR))

        count_stmt = select(func.count()).select_from(Gallery).where(*filters)
        total = (await self.db.execute(count_stmt)).scalar()

        stmt = select(Gallery).where(*filters)
        if sort_by in (GalleryListSortBy.PHOTO_COUNT, GalleryListSortBy.TOTAL_SIZE_BYTES):
            photo_stats = (
                select(
                    Photo.gallery_id.label("gallery_id"),
                    func.count(Photo.id).label("photo_count"),
                    func.coalesce(func.sum(Photo.file_size), 0).label("total_size_bytes"),
                )
                .group_by(Photo.gallery_id)
                .subquery()
            )
            stmt = stmt.outerjoin(photo_stats, photo_stats.c.gallery_id == Gallery.id)
            order_by_clauses = self._build_gallery_order_clauses(
                sort_by,
                order,
                photo_count_column=photo_stats.c.photo_count,
                total_size_column=photo_stats.c.total_size_bytes,
            )
        else:
            order_by_clauses = self._build_gallery_order_clauses(sort_by, order)

        stmt = stmt.order_by(*order_by_clauses).offset((page - 1) * size).limit(size)
        galleries = (await self.db.execute(stmt)).scalars().all()

        return await self._finish_read((list(galleries), total))

    async def get_gallery_by_id_and_owner(self, gallery_id: uuid.UUID, owner_id: uuid.UUID) -> Gallery | None:
        stmt = select(Gallery).where(Gallery.id == gallery_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False))
        gallery = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(gallery)

    async def get_sharelinks_by_gallery(self, gallery_id: uuid.UUID, owner_id: uuid.UUID) -> list[ShareLink]:
        stmt = (
            select(ShareLink)
            .join(ShareLink.gallery)
            .where(
                ShareLink.gallery_id == gallery_id,
                ShareLink.scope_type == ShareScopeType.GALLERY.value,
                Gallery.owner_id == owner_id,
                Gallery.is_deleted.is_(False),
            )
            .order_by(ShareLink.created_at.desc())
        )
        sharelinks = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(sharelinks)

    async def update_gallery(
        self,
        gallery_id: uuid.UUID,
        owner_id: uuid.UUID,
        name: str | None = None,
        shooting_date: date | None = None,
        project_id: uuid.UUID | None = None,
        project_position: int | None = None,
        project_visibility: ProjectVisibilitySchema | None = None,
        public_sort_by: GalleryPhotoSortBy | None = None,
        public_sort_order: SortOrder | None = None,
        cover_photo_id: uuid.UUID | None = None,
        cover_focal_x: float | None = None,
        cover_focal_y: float | None = None,
        cover_display_option: CoverDisplayOption | None = None,
        public_photo_spacing: PhotoSpacing | None = None,
        public_color_scheme: PublicColorScheme | None = None,
        fields_set: set[str] | None = None,
        title_font: TitleFont | None = None,
        title_position: TitlePosition | None = None,
    ) -> Gallery | None:
        gallery = await self.db.scalar(select(Gallery).where(Gallery.id == gallery_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False)).execution_options(populate_existing=True))
        if gallery is None:
            await self._finish_read(None)
            return None

        active_fields = fields_set or set()
        if active_fields & {"project_id", "project_position"}:
            source_project_id = gallery.project_id
            target_project_id = project_id if "project_id" in active_fields else source_project_id
            projects = {pid for pid in (source_project_id, target_project_id) if pid is not None}
            memberships = await lock_project_galleries(self.db, owner_id, projects, gallery_id=gallery_id)
            if gallery not in memberships or gallery.project_id != source_project_id:
                await self._finish_read(None)
                return None
        if "cover_photo_id" in active_fields and cover_photo_id is not None:
            valid_cover_photo_id = (await self.db.execute(select(Photo.id).where(*self._build_cover_photo_filters(gallery_id, cover_photo_id)))).scalar_one_or_none()
            if valid_cover_photo_id is None:
                await self._finish_read(None)
                return None

        updated = False
        if name is not None:
            gallery.name = name
            updated = True
        if shooting_date is not None:
            gallery.shooting_date = shooting_date
            updated = True
        if active_fields & {"project_id", "project_position"}:
            if source_project_id != target_project_id and source_project_id is not None:
                self._reindex_project_galleries([entry for entry in memberships if entry.project_id == source_project_id and entry.id != gallery_id])
            gallery.project_id = target_project_id
            if target_project_id is None:
                gallery.project_position = 0
            elif source_project_id != target_project_id or project_position is not None:
                target_galleries = [entry for entry in memberships if entry.project_id == target_project_id and entry.id != gallery_id]
                insert_index = self._bound_project_index(project_position, len(target_galleries))
                target_galleries.insert(insert_index, gallery)
                self._reindex_project_galleries(target_galleries)
            updated = True
        if project_visibility is not None:
            gallery.project_visibility = project_visibility.value
            updated = True
        if public_sort_by is not None:
            gallery.public_sort_by = public_sort_by.value
            updated = True
        if public_sort_order is not None:
            gallery.public_sort_order = public_sort_order.value
            updated = True
        if "cover_photo_id" in active_fields:
            gallery.cover_photo_id = cover_photo_id
            updated = True
        if cover_focal_x is not None:
            gallery.cover_focal_x = cover_focal_x
            updated = True
        if cover_focal_y is not None:
            gallery.cover_focal_y = cover_focal_y
            updated = True
        if cover_display_option is not None:
            gallery.cover_display_option = cover_display_option.value
            updated = True
        if public_photo_spacing is not None:
            gallery.public_photo_spacing = public_photo_spacing.value
            updated = True
        if public_color_scheme is not None:
            gallery.public_color_scheme = public_color_scheme.value
            updated = True
        if title_font is not None:
            gallery.title_font = title_font.value
            updated = True
        if title_position is not None:
            gallery.title_position = title_position.value
            updated = True

        if updated:
            await self.db.commit()
            await self.db.refresh(gallery)
        return gallery

    async def soft_delete_gallery(self, gallery_id: uuid.UUID, owner_id: uuid.UUID) -> bool:
        stmt = select(Gallery).where(Gallery.id == gallery_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False)).with_for_update()
        gallery = await self.db.scalar(stmt)
        if gallery is None:
            return await self._finish_read(False)
        gallery.is_deleted = True
        await enqueue_gallery_cleanup(self.db, [gallery_id])
        await self.db.commit()
        return True

    async def get_photo_by_id_and_gallery(self, photo_id: uuid.UUID, gallery_id: uuid.UUID) -> Photo | None:
        stmt = select(Photo).join(Photo.gallery).where(Photo.id == photo_id, Photo.gallery_id == gallery_id, Gallery.is_deleted.is_(False))
        photo = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(photo)

    async def set_cover_photo(self, gallery_id: uuid.UUID, photo_id: uuid.UUID, owner_id: uuid.UUID) -> Gallery | None:
        # Perform single UPDATE with RETURNING to avoid loading objects into memory.
        # Only successful media with a valid thumbnail and (for videos) playback key can be set as cover.
        stmt = (
            update(Gallery)
            .where(
                Gallery.id == gallery_id,
                Gallery.owner_id == owner_id,
                Gallery.is_deleted.is_(False),
            )
            .where(select(1).select_from(Photo).where(*self._build_cover_photo_filters(gallery_id, photo_id)).exists())
            .values(cover_photo_id=photo_id)
            .returning(Gallery)
        )

        result = await self.db.execute(stmt)
        updated_gallery = result.scalars().first()
        if not updated_gallery:
            return None

        # Commit the change and return the refreshed gallery object
        await self.db.commit()
        # The returned `updated_gallery` is populated via RETURNING; refresh for any deferred attributes
        await self.db.refresh(updated_gallery)
        return updated_gallery

    async def clear_cover_photo(self, gallery_id: uuid.UUID, owner_id: uuid.UUID) -> Gallery | None:
        gallery = await self.get_gallery_by_id_and_owner(gallery_id, owner_id)
        if not gallery:
            return None
        gallery.cover_photo_id = None
        await self.db.commit()
        await self.db.refresh(gallery)
        return gallery

    async def get_photo_by_id_and_owner(self, photo_id: uuid.UUID, owner_id: uuid.UUID) -> Photo | None:
        stmt = select(Photo).join(Photo.gallery).where(Photo.id == photo_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False))
        photo = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(photo)

    async def get_photos_by_gallery_id(self, gallery_id: uuid.UUID) -> list[Photo]:
        stmt = select(Photo).join(Photo.gallery).where(Photo.gallery_id == gallery_id, Gallery.is_deleted.is_(False)).order_by(Photo.display_name.asc())
        photos = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(photos)

    async def get_photo_count_by_gallery(self, gallery_id: uuid.UUID, search: str | None = None) -> int:
        stmt = select(func.count()).select_from(Photo).join(Photo.gallery).where(*self._build_photo_filters(gallery_id, search))
        count = int((await self.db.execute(stmt)).scalar() or 0)
        return await self._finish_read(count)

    async def get_photo_stats_by_gallery(self, gallery_id: uuid.UUID) -> GalleryPhotoStats:
        count, total_size = (await self.db.execute(gallery_photo_stats_stmt(gallery_id))).one()
        return await self._finish_read(GalleryPhotoStats(photo_count=int(count or 0), total_size_bytes=int(total_size or 0)))

    async def get_photo_total_size_by_gallery(self, gallery_id: uuid.UUID) -> int:
        stmt = gallery_photo_total_size_stmt(gallery_id)
        total_size = int((await self.db.execute(stmt)).scalar() or 0)
        return await self._finish_read(total_size)

    async def has_active_share_links(self, gallery_id: uuid.UUID) -> bool:
        """Check if gallery has any active share links."""
        now = datetime.now(UTC).replace(tzinfo=None)
        stmt = (
            select(func.count())
            .select_from(ShareLink)
            .where(
                ShareLink.gallery_id == gallery_id,
                ShareLink.scope_type == ShareScopeType.GALLERY.value,
                ShareLink.is_active.is_(True),
                (ShareLink.expires_at.is_(None) | (ShareLink.expires_at > now)),
            )
        )
        count = int((await self.db.execute(stmt)).scalar() or 0)
        return await self._finish_read(count > 0)

    async def get_recent_photo_thumbnail_keys_by_gallery(self, gallery_id: uuid.UUID, limit: int = 3) -> list[str]:
        stmt = (
            select(Photo.thumbnail_object_key)
            .join(Photo.gallery)
            .where(
                Photo.gallery_id == gallery_id,
                Gallery.is_deleted.is_(False),
                Photo.thumbnail_object_key.is_not(None),
                Photo.status == PhotoUploadStatus.SUCCESSFUL,
            )
            .order_by(Photo.uploaded_at.desc(), Photo.id.desc())
            .limit(limit)
        )
        keys = [key for key in (await self.db.execute(stmt)).scalars().all() if key]
        return await self._finish_read(keys)

    async def get_gallery_list_enrichment(
        self,
        gallery_ids: list[uuid.UUID],
        cover_photo_ids: list[uuid.UUID],
        recent_limit: int = 3,
        *,
        status: PhotoUploadStatus | None = None,
    ) -> tuple[
        dict[uuid.UUID, int],
        dict[uuid.UUID, int],
        set[uuid.UUID],
        dict[uuid.UUID, str],
        dict[uuid.UUID, list[str]],
    ]:
        """Return batched enrichment data used by gallery list responses.

        When `status` is provided, photo counts and total sizes are filtered
        to that status (e.g. SUCCESSFUL for public project views). Owner
        statistics should omit the filter.
        """
        if not gallery_ids:
            return await self._finish_read(({}, {}, set(), {}, {}))

        photo_stats_conditions: list = [
            Photo.gallery_id.in_(gallery_ids),
            Gallery.is_deleted.is_(False),
        ]
        if status is not None:
            photo_stats_conditions.append(Photo.status == status)
        if status == PhotoUploadStatus.SUCCESSFUL:
            photo_stats_conditions.append(public_media_ready())

        photo_stats_stmt = (
            select(
                Photo.gallery_id,
                func.count(Photo.id),
                func.coalesce(func.sum(Photo.file_size), 0),
            )
            .join(Photo.gallery)
            .where(*photo_stats_conditions)
            .group_by(Photo.gallery_id)
        )
        photo_stats_rows = (await self.db.execute(photo_stats_stmt)).all()
        photo_count_by_gallery: dict[uuid.UUID, int] = {}
        total_size_by_gallery: dict[uuid.UUID, int] = {}
        for gallery_id, count, total_size in photo_stats_rows:
            photo_count_by_gallery[gallery_id] = int(count or 0)
            total_size_by_gallery[gallery_id] = int(total_size or 0)

        now = datetime.now(UTC).replace(tzinfo=None)
        active_share_stmt = (
            select(ShareLink.gallery_id)
            .where(
                ShareLink.gallery_id.in_(gallery_ids),
                ShareLink.scope_type == ShareScopeType.GALLERY.value,
                ShareLink.is_active.is_(True),
                or_(ShareLink.expires_at.is_(None), ShareLink.expires_at > now),
            )
            .group_by(ShareLink.gallery_id)
        )
        active_share_gallery_ids = {gallery_id for gallery_id in (await self.db.execute(active_share_stmt)).scalars().all() if gallery_id is not None}

        cover_thumbnail_by_photo_id: dict[uuid.UUID, str] = {}
        if cover_photo_ids:
            cover_stmt = (
                select(Photo.id, Photo.thumbnail_object_key)
                .join(Photo.gallery)
                .where(
                    Photo.id.in_(cover_photo_ids),
                    Photo.thumbnail_object_key.is_not(None),
                    Photo.status == PhotoUploadStatus.SUCCESSFUL,
                    Gallery.is_deleted.is_(False),
                    Photo.gallery_id.in_(gallery_ids),
                )
            )
            cover_thumbnail_by_photo_id = {photo_id: thumbnail_key for photo_id, thumbnail_key in (await self.db.execute(cover_stmt)).all() if thumbnail_key}

        recent_thumbnail_keys_by_gallery: dict[uuid.UUID, list[str]] = {}
        if recent_limit > 0:
            ranked_thumbnails = (
                select(
                    Photo.gallery_id.label("gallery_id"),
                    Photo.thumbnail_object_key.label("thumbnail_object_key"),
                    func.row_number()
                    .over(
                        partition_by=Photo.gallery_id,
                        order_by=(Photo.uploaded_at.desc(), Photo.id.desc()),
                    )
                    .label("rank"),
                )
                .join(Photo.gallery)
                .where(
                    Photo.gallery_id.in_(gallery_ids),
                    Gallery.is_deleted.is_(False),
                    Photo.thumbnail_object_key.is_not(None),
                    Photo.status == PhotoUploadStatus.SUCCESSFUL,
                )
                .subquery()
            )
            recent_stmt = (
                select(ranked_thumbnails.c.gallery_id, ranked_thumbnails.c.thumbnail_object_key)
                .where(ranked_thumbnails.c.rank <= recent_limit)
                .order_by(ranked_thumbnails.c.gallery_id, ranked_thumbnails.c.rank)
            )
            for gallery_id, thumbnail_key in (await self.db.execute(recent_stmt)).all():
                if not thumbnail_key:
                    continue
                recent_thumbnail_keys_by_gallery.setdefault(gallery_id, []).append(thumbnail_key)

        return await self._finish_read(
            (
                photo_count_by_gallery,
                total_size_by_gallery,
                active_share_gallery_ids,
                cover_thumbnail_by_photo_id,
                recent_thumbnail_keys_by_gallery,
            )
        )

    async def get_photos_by_gallery_paginated(
        self,
        gallery_id: uuid.UUID,
        limit: int | None,
        offset: int,
        search: str | None = None,
        sort_by: GalleryPhotoSortBy = GalleryPhotoSortBy.UPLOADED_AT,
        order: SortOrder = SortOrder.DESC,
    ) -> list[Photo]:
        stmt = select(Photo).join(Photo.gallery).where(*self._build_photo_filters(gallery_id, search)).order_by(*build_photo_order_clauses(sort_by, order)).offset(offset)
        if limit is not None:
            stmt = stmt.limit(limit)
        photos = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(photos)

    async def get_photos_by_ids_and_gallery(self, gallery_id: uuid.UUID, photo_ids: list[uuid.UUID]) -> list[Photo]:
        if not photo_ids:
            return []
        stmt = select(Photo).join(Photo.gallery).where(Photo.gallery_id == gallery_id, Photo.id.in_(photo_ids), Gallery.is_deleted.is_(False))
        photos = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(photos)

    async def lock_upload_gallery(self, gallery_id: uuid.UUID, owner_id: uuid.UUID) -> bool:
        stmt = select(Gallery.id).where(Gallery.id == gallery_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False)).with_for_update(read=True, of=Gallery)
        return await self.db.scalar(stmt) is not None

    async def lock_upload_photos(self, gallery_id: uuid.UUID, photo_ids: list[uuid.UUID]) -> dict[uuid.UUID, Photo]:
        if not photo_ids:
            return {}
        stmt = select(Photo).where(Photo.gallery_id == gallery_id, Photo.id.in_(photo_ids)).order_by(Photo.id).with_for_update().execution_options(populate_existing=True)
        return {photo.id: photo for photo in (await self.db.scalars(stmt)).all()}

    async def get_upload_intents(self, gallery_id: uuid.UUID, keys: list[uuid.UUID]) -> dict[uuid.UUID, PhotoUploadIntent]:
        if not keys:
            return {}
        stmt = select(PhotoUploadIntent).where(PhotoUploadIntent.gallery_id == gallery_id, PhotoUploadIntent.client_upload_id.in_(keys))
        return {intent.client_upload_id: intent for intent in (await self.db.scalars(stmt)).all()}

    async def upload_signing_targets(self, gallery_id: uuid.UUID, keys: list[uuid.UUID]) -> dict[uuid.UUID, tuple[uuid.UUID, str] | None]:
        """Return detached pending targets and known terminal or accepted keys."""
        if not keys:
            return {}
        stmt = (
            select(PhotoUploadIntent.client_upload_id, Photo.id, Photo.object_key, Photo.status)
            .outerjoin(Photo, Photo.id == PhotoUploadIntent.photo_id)
            .where(PhotoUploadIntent.gallery_id == gallery_id, PhotoUploadIntent.client_upload_id.in_(keys))
        )
        targets = {key: (photo_id, object_key) if status == PhotoUploadStatus.PENDING else None for key, photo_id, object_key, status in await self.db.execute(stmt)}
        return await self._finish_read(targets)

    async def claim_upload_intents(self, gallery_id: uuid.UUID, requests: dict[uuid.UUID, PhotoUploadIntentRequest]) -> dict[uuid.UUID, PhotoUploadIntent]:
        if not requests:
            return {}
        # Existing keys never change ownership. Do not take their row locks:
        # photo deletion may already hold the photo and need to NULL the FK.
        stmt = (
            pg_insert(PhotoUploadIntent)
            .values(
                [
                    {"gallery_id": gallery_id, "client_upload_id": key, "filename": file.filename, "file_size": file.file_size, "content_type": file.content_type}
                    for key, file in sorted(requests.items())
                ]
            )
            .on_conflict_do_nothing(index_elements=[PhotoUploadIntent.gallery_id, PhotoUploadIntent.client_upload_id])
            .returning(PhotoUploadIntent)
        )
        return {intent.client_upload_id: intent for intent in (await self.db.scalars(stmt)).all()}

    async def set_photo_status(self, photo: Photo, status: PhotoUploadStatus) -> Photo:
        photo.status = status
        await self.db.commit()
        await self.db.refresh(photo)
        return photo

    async def set_photos_statuses(self, photo_map: dict[uuid.UUID, Photo], status_updates: dict[uuid.UUID, PhotoUploadStatus], commit: bool = True) -> None:
        if not status_updates:
            return

        # Group by status to do bulk updates
        status_groups: dict[PhotoUploadStatus, list[uuid.UUID]] = {}
        for photo_id, status in status_updates.items():
            status_groups.setdefault(status, []).append(photo_id)

        for status, photo_ids in status_groups.items():
            await self.db.execute(update(Photo).where(Photo.id.in_(photo_ids)).values(status=status))

        # Also update the objects in memory so they reflect the new state
        for photo_id, status in status_updates.items():
            photo = photo_map.get(photo_id)
            if photo:
                photo.status = status

        if commit:
            await self.db.commit()

    async def create_photo(
        self,
        gallery_id: uuid.UUID,
        object_key: str,
        thumbnail_object_key: str,
        file_size: int,
        display_name: str | None = None,
        width: int | None = None,
        height: int | None = None,
    ) -> Photo:
        resolved_display_name = display_name or (object_key.split("/", 1)[1] if "/" in object_key else object_key)
        photo = Photo(
            gallery_id=gallery_id,
            object_key=object_key,
            thumbnail_object_key=thumbnail_object_key,
            display_name=resolved_display_name,
            file_size=file_size,
            width=width,
            height=height,
        )
        self.db.add(photo)
        await self.db.commit()
        await self.db.refresh(photo)
        return photo

    async def _batch_display_names(self, gallery_id: uuid.UUID, desired_names: list[str]) -> list[str]:
        """Probe only candidate names through the existing case-insensitive unique index."""
        occupied: set[str] = set()
        checked: set[str] = set()
        # PostgreSQL's collation is authoritative for non-ASCII case mappings.
        unicode_names = list(dict.fromkeys(name for name in desired_names if not name.isascii()))
        lowered = (await self.db.execute(select(*(func.lower(name) for name in unicode_names)))).one() if unicode_names else ()
        normalized_names = dict(zip(unicode_names, lowered, strict=True))
        parts = [(*split_name_and_ext(name), normalized_names.get(name, name.lower())) for name in desired_names]
        while True:
            allocated = occupied.copy()
            next_suffix: dict[str, int] = {}
            names = []
            probes: set[str] = set()
            for desired, (stem, suffix, base) in zip(desired_names, parts, strict=True):
                lower_stem, lower_suffix = split_name_and_ext(base)
                n = next_suffix.get(base, 0)
                normalized = base if n == 0 else f"{lower_stem} ({n}){lower_suffix}"
                while normalized in allocated:
                    n += 1
                    normalized = f"{lower_stem} ({n}){lower_suffix}"
                candidate = desired if n == 0 else f"{stem} ({n}){suffix}"
                next_suffix[base] = n + 1
                names.append(candidate)
                allocated.add(normalized)
                if normalized not in checked:
                    probes.add(normalized)
                    if n > 1:
                        probes.update(f"{lower_stem} ({i}){lower_suffix}" for i in range(n + 1, n + 32))
            probes.difference_update(checked)
            if not probes:
                return names
            normalized_column = func.lower(Photo.display_name)
            stmt = select(normalized_column).where(Photo.gallery_id == gallery_id, normalized_column.in_(probes))
            collisions = set((await self.db.scalars(stmt)).all())
            if collisions.isdisjoint(allocated):
                return names
            checked.update(probes)
            occupied.update(collisions)

    async def create_photos_batch(self, photos_data: list[dict]) -> list[Photo]:
        """Insert photos and return the committed display names in the caller's transaction."""
        now = datetime.now(UTC).replace(tzinfo=None)
        groups: dict[uuid.UUID, list[tuple[dict, str]]] = {}
        for index, data in enumerate(photos_data):
            data["uploaded_at"] = now + timedelta(microseconds=index)
            data.setdefault("multipart_upload_id", None)
            desired_name = data.get("display_name") or str(data["object_key"]).split("/", 1)[-1]
            groups.setdefault(data["gallery_id"], []).append((data, desired_name))

        for attempt in range(3):
            for gallery_id, entries in groups.items():
                names = await self._batch_display_names(gallery_id, [name for _, name in entries])
                for (data, _), name in zip(entries, names, strict=True):
                    data["display_name"] = name
            try:
                async with self.db.begin_nested():
                    return list((await self.db.scalars(insert(Photo).values(photos_data).returning(Photo))).all())
            except IntegrityError as exc:
                if attempt == 2 or getattr(getattr(exc.orig, "diag", None), "constraint_name", None) != "ix_photos_gallery_id_display_name_lower":
                    raise
                # Rename writers may claim a candidate after the indexed probe.
        raise AssertionError("unreachable")

    async def delete_photo(self, photo_id: uuid.UUID, gallery_id: uuid.UUID, owner_id: uuid.UUID, s3_client: "AsyncS3Client") -> bool:  # type: ignore
        photo = await self.get_photo_by_id_and_owner(photo_id, owner_id)
        if not photo or photo.gallery_id != gallery_id:
            return False

        user_repo = UserRepository(self.db)
        if photo.status in (PhotoUploadStatus.SUCCESSFUL, PhotoUploadStatus.PROCESSING):
            await user_repo.decrement_storage_used(owner_id, photo.file_size, commit=False)
        elif photo.status == PhotoUploadStatus.PENDING:
            await user_repo.release_reserved_storage(owner_id, photo.file_size, commit=False)

        # Note: S3 deletion is done asynchronously in a background task
        # This method only deletes from database
        await self.db.delete(photo)
        await self.db.commit()
        return True

    async def rename_photo(self, photo_id: uuid.UUID, gallery_id: uuid.UUID, owner_id: uuid.UUID, new_filename: str) -> Photo | None:  # type: ignore
        """Rename a photo by updating its display name only."""

        photo = await self.get_photo_by_id_and_owner(photo_id, owner_id)
        if not photo or photo.gallery_id != gallery_id:
            return None

        sanitized_filename = sanitize_filename(new_filename)
        photo.display_name = await self._make_unique_display_name(gallery_id, sanitized_filename, exclude_photo_id=photo.id)
        await self.db.commit()
        await self.db.refresh(photo)
        return photo

    async def rename_photo_async(self, photo_id: uuid.UUID, gallery_id: uuid.UUID, owner_id: uuid.UUID, new_filename: str) -> Photo | None:  # type: ignore
        """Rename a photo by updating its display name only.

        NOTE: DB calls are direct (no run_in_threadpool) to avoid session lifecycle race conditions.
        Short DB operations can safely block in async context.
        """
        photo = await self.get_photo_by_id_and_owner(photo_id, owner_id)
        if not photo or photo.gallery_id != gallery_id:
            return None

        sanitized_filename = sanitize_filename(new_filename)
        photo.display_name = await self._make_unique_display_name(gallery_id, sanitized_filename, exclude_photo_id=photo.id)
        await self.db.commit()
        await self.db.refresh(photo)
        return photo

    async def create_sharelink(
        self,
        gallery_id: uuid.UUID,
        expires_at: datetime | None,
        label: str | None = None,
        is_active: bool = True,
        password_hash: str | None = None,
    ) -> ShareLink:
        sharelink = ShareLink(
            gallery_id=gallery_id,
            scope_type=ShareScopeType.GALLERY.value,
            label=label,
            password_hash=password_hash,
            is_active=is_active,
            expires_at=expires_at,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
        )
        self.db.add(sharelink)
        await self.db.commit()
        await self.db.refresh(sharelink)
        return sharelink

    async def update_sharelink(
        self,
        sharelink_id: uuid.UUID,
        gallery_id: uuid.UUID,
        owner_id: uuid.UUID,
        *,
        label: str | None = None,
        expires_at: datetime | None = None,
        is_active: bool | None = None,
        password_hash: str | None = None,
        password_clear: bool | None = None,
        fields_set: set[str],
    ) -> ShareLink | None:
        gallery = await self.get_gallery_by_id_and_owner(gallery_id, owner_id)
        if not gallery:
            return None

        stmt = select(ShareLink).where(ShareLink.id == sharelink_id, ShareLink.gallery_id == gallery_id, ShareLink.scope_type == ShareScopeType.GALLERY.value)
        sharelink = (await self.db.execute(stmt)).scalar_one_or_none()
        if not sharelink:
            return None

        updated = False
        if "label" in fields_set:
            sharelink.label = label
            updated = True
        if "expires_at" in fields_set:
            sharelink.expires_at = expires_at
            updated = True
        if "is_active" in fields_set:
            if is_active is None:
                raise ValueError("is_active cannot be null")
            sharelink.is_active = is_active
            updated = True
        if "password" in fields_set:
            if password_hash is None:
                raise ValueError("password cannot be null")
            sharelink.password_hash = password_hash
            updated = True
        if "password_clear" in fields_set:
            if password_clear is None:
                raise ValueError("password_clear cannot be null")
            if password_clear:
                sharelink.password_hash = None
                updated = True

        if updated:
            sharelink.updated_at = datetime.now(UTC)
            await self.db.commit()
            await self.db.refresh(sharelink)

        return sharelink

    async def delete_sharelink(self, sharelink_id: uuid.UUID, gallery_id: uuid.UUID, owner_id: uuid.UUID) -> bool:
        # First verify gallery ownership
        gallery = await self.get_gallery_by_id_and_owner(gallery_id, owner_id)
        if not gallery:
            return False

        # Then find and delete the sharelink
        stmt = select(ShareLink).where(ShareLink.id == sharelink_id, ShareLink.gallery_id == gallery_id, ShareLink.scope_type == ShareScopeType.GALLERY.value)
        sharelink = (await self.db.execute(stmt)).scalar_one_or_none()
        if not sharelink:
            return False

        await self.db.delete(sharelink)
        await self.db.commit()
        return True
