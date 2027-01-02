import uuid
from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import asc, delete, desc, func, or_, select, true, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.sql import ColumnElement

from viewport.gallery_constants import PUBLIC_GALLERY_SORT_BY_DEFAULT, PUBLIC_GALLERY_SORT_ORDER_DEFAULT
from viewport.models.gallery import Gallery, MediaType, Photo, PhotoUploadStatus, ProjectVisibility
from viewport.models.project import Project
from viewport.models.sharelink import ShareLink, ShareScopeType
from viewport.models.user import User
from viewport.repositories.base_repository import BaseRepository
from viewport.repositories.gallery_repository import ProjectDeletedError, lock_project_galleries
from viewport.repositories.query_utils import LIKE_ESCAPE_CHAR as DEFAULT_LIKE_ESCAPE_CHAR
from viewport.repositories.query_utils import escape_like_term, literal_like_pattern
from viewport.schemas.appearance import AppearanceApplyRequest
from viewport.schemas.gallery import CoverDisplayOption, GalleryPhotoSortBy, PhotoSpacing, PublicColorScheme, SortOrder, TitleFont, TitlePosition
from viewport.schemas.gallery import ProjectVisibility as ProjectVisibilitySchema
from viewport.schemas.project import ProjectListSortBy
from viewport.services.account_deletion import enqueue_gallery_cleanup

_UNSET = object()
"""Module-level sentinel: kwargs=UNSET → "not provided" (diff from None="clear")."""
DEFAULT_PUBLIC_SORT_BY = GalleryPhotoSortBy(PUBLIC_GALLERY_SORT_BY_DEFAULT)
DEFAULT_PUBLIC_SORT_ORDER = SortOrder(PUBLIC_GALLERY_SORT_ORDER_DEFAULT)


class AppearanceApplyConflictError(Exception):
    """The saved appearance or its gallery targets could not be confirmed."""


class ProjectRepository(BaseRepository):
    LIKE_ESCAPE_CHAR = DEFAULT_LIKE_ESCAPE_CHAR

    @classmethod
    def _escape_like_term(cls, value: str) -> str:
        return escape_like_term(value, cls.LIKE_ESCAPE_CHAR)

    @staticmethod
    def _build_project_order_clauses(
        sort_by: ProjectListSortBy,
        order: SortOrder,
        *,
        photo_count_column=None,
        total_size_column=None,
    ):
        order_fn = asc if order == SortOrder.ASC else desc

        if sort_by == ProjectListSortBy.MANUAL_ORDER:
            return [order_fn(Project.manual_order), order_fn(Project.created_at), order_fn(Project.id)]

        if sort_by == ProjectListSortBy.NAME:
            return [order_fn(func.lower(Project.name)), order_fn(Project.created_at), order_fn(Project.id)]

        if sort_by == ProjectListSortBy.SHOOTING_DATE:
            return [order_fn(Project.shooting_date), order_fn(Project.created_at), order_fn(Project.id)]

        if sort_by == ProjectListSortBy.PHOTO_COUNT and photo_count_column is not None:
            return [order_fn(func.coalesce(photo_count_column, 0)), order_fn(Project.created_at), order_fn(Project.id)]

        if sort_by == ProjectListSortBy.TOTAL_SIZE_BYTES and total_size_column is not None:
            return [order_fn(func.coalesce(total_size_column, 0)), order_fn(Project.created_at), order_fn(Project.id)]

        return [order_fn(Project.created_at), order_fn(Project.id)]

    async def apply_appearance_to_galleries(self, project_id: uuid.UUID, owner_id: uuid.UUID, confirmation: AppearanceApplyRequest) -> int | None:
        try:
            style = (
                (
                    await self.db.execute(
                        select(Project.cover_display_option, Project.public_photo_spacing, Project.public_color_scheme, Project.title_font, Project.title_position)
                        .where(Project.id == project_id, Project.owner_id == owner_id, Project.is_deleted.is_(False))
                        .with_for_update()
                    )
                )
                .mappings()
                .one_or_none()
            )
            if style is None:
                return await self._finish_read(None)

            if style != confirmation.style.model_dump():
                raise AppearanceApplyConflictError("Saved project appearance changed")

            # The project lock blocks incoming FK references. Existing writers can lock
            # galleries first, so don't wait on their row locks while holding the project.
            gallery_ids = (
                await self.db.scalars(
                    select(Gallery.id)
                    .where(Gallery.project_id == project_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False))
                    .order_by(Gallery.id)
                    .with_for_update(nowait=True)
                )
            ).all()
            expected_ids = set(confirmation.gallery_ids)
            if len(expected_ids) != len(confirmation.gallery_ids) or len(expected_ids) != len(gallery_ids) or any(gallery_id not in expected_ids for gallery_id in gallery_ids):
                raise AppearanceApplyConflictError("Project galleries changed")

            if gallery_ids:
                await self.db.execute(update(Gallery).where(Gallery.id.in_(gallery_ids)).values(**style))
            await self.db.commit()
            return len(gallery_ids)
        except OperationalError as exc:
            await self.db.rollback()
            if getattr(exc.orig, "sqlstate", None) == "55P03":
                raise AppearanceApplyConflictError("Project galleries are busy; try again") from exc
            raise
        except Exception:
            await self.db.rollback()
            raise

    async def _next_manual_order(self, owner_id: uuid.UUID) -> int:
        await self._lock_project_order(owner_id)
        stmt = select(func.coalesce(func.min(Project.manual_order), 0) - 1).where(
            Project.owner_id == owner_id,
            Project.is_deleted.is_(False),
        )
        return int((await self.db.execute(stmt)).scalar_one())

    async def _lock_project_order(self, owner_id: uuid.UUID) -> None:
        await self.db.execute(select(User.id).where(User.id == owner_id).with_for_update())

    async def create_project(self, owner_id: uuid.UUID, name: str, shooting_date: date | None = None) -> Project:
        project = Project(
            owner_id=owner_id,
            name=name,
            shooting_date=shooting_date or datetime.now(UTC).date(),
            manual_order=await self._next_manual_order(owner_id),
        )
        self.db.add(project)
        await self.db.commit()
        await self.db.refresh(project)
        return project

    async def create_compatibility_project_for_gallery(
        self,
        gallery_id: uuid.UUID,
        owner_id: uuid.UUID,
        *,
        project_name: str,
        shooting_date: date | None = None,
        gallery_name: str | None = None,
        project_visibility: ProjectVisibilitySchema | None = None,
        public_sort_by: GalleryPhotoSortBy | None = None,
        public_sort_order: SortOrder | None = None,
        title_font: TitleFont | None = None,
        title_position: TitlePosition | None = None,
    ) -> tuple[Project, Gallery] | None:
        gallery = await self.db.scalar(select(Gallery).where(Gallery.id == gallery_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False)).execution_options(populate_existing=True))
        if gallery is None:
            await self._finish_read(None)
            return None
        source_id = gallery.project_id
        try:
            source_galleries = await lock_project_galleries(self.db, owner_id, {source_id} if source_id else set(), gallery_id=gallery_id)
        except ProjectDeletedError:
            return None
        if gallery not in source_galleries or gallery.project_id != source_id:
            await self._finish_read(None)
            return None
        if source_id is not None:
            for index, source_gallery in enumerate([entry for entry in source_galleries if entry.id != gallery.id]):
                source_gallery.project_position = index

        resolved_shooting_date = shooting_date or gallery.shooting_date or datetime.now(UTC).date()
        project = Project(
            owner_id=owner_id,
            name=project_name,
            shooting_date=resolved_shooting_date,
            manual_order=await self._next_manual_order(owner_id),
        )
        self.db.add(project)

        try:
            await self.db.flush()
            gallery.project_id = project.id
            gallery.project_position = 0
            if gallery_name is not None:
                gallery.name = gallery_name
            if shooting_date is not None:
                gallery.shooting_date = shooting_date
            if project_visibility is not None:
                gallery.project_visibility = project_visibility.value
            if public_sort_by is not None:
                gallery.public_sort_by = public_sort_by.value
            if public_sort_order is not None:
                gallery.public_sort_order = public_sort_order.value
            if title_font is not None:
                gallery.title_font = title_font.value
            if title_position is not None:
                gallery.title_position = title_position.value
            await self.db.commit()
        except Exception:
            await self.db.rollback()
            raise

        await self.db.refresh(project)
        await self.db.refresh(gallery)
        return project, gallery

    async def create_project_with_initial_gallery(
        self,
        owner_id: uuid.UUID,
        name: str,
        shooting_date: date | None = None,
        *,
        initial_gallery_name: str | None = None,
        public_sort_by: GalleryPhotoSortBy = DEFAULT_PUBLIC_SORT_BY,
        public_sort_order: SortOrder = DEFAULT_PUBLIC_SORT_ORDER,
        project_visibility: ProjectVisibility = ProjectVisibility.LISTED,
    ) -> tuple[Project, Gallery]:
        resolved_shooting_date = shooting_date or datetime.now(UTC).date()
        project = Project(
            owner_id=owner_id,
            name=name,
            shooting_date=resolved_shooting_date,
            manual_order=await self._next_manual_order(owner_id),
        )
        gallery = Gallery(
            owner_id=owner_id,
            project=project,
            project_position=0,
            project_visibility=project_visibility.value,
            name=initial_gallery_name if initial_gallery_name is not None else name,
            shooting_date=resolved_shooting_date,
            public_sort_by=public_sort_by.value,
            public_sort_order=public_sort_order.value,
        )

        self.db.add(project)
        self.db.add(gallery)
        try:
            await self.db.flush()
            await self.db.commit()
        except Exception:
            await self.db.rollback()
            raise

        await self.db.refresh(project)
        await self.db.refresh(gallery)
        return project, gallery

    async def get_projects_by_owner(
        self,
        owner_id: uuid.UUID,
        page: int,
        size: int,
        search: str | None = None,
        sort_by: ProjectListSortBy = ProjectListSortBy.CREATED_AT,
        order: SortOrder = SortOrder.DESC,
    ) -> tuple[list[Project], int]:
        filters = [Project.owner_id == owner_id, Project.is_deleted.is_(False)]
        if search:
            filters.append(Project.name.ilike(literal_like_pattern(search, self.LIKE_ESCAPE_CHAR), escape=self.LIKE_ESCAPE_CHAR))

        total_stmt = select(func.count()).select_from(Project).where(*filters)
        total = int((await self.db.execute(total_stmt)).scalar() or 0)

        stmt = select(Project).where(*filters)
        if sort_by in (ProjectListSortBy.PHOTO_COUNT, ProjectListSortBy.TOTAL_SIZE_BYTES):
            project_stats = (
                select(
                    Gallery.project_id.label("project_id"),
                    func.count(Photo.id).label("photo_count"),
                    func.coalesce(func.sum(Photo.file_size), 0).label("total_size_bytes"),
                )
                .outerjoin(Photo, Photo.gallery_id == Gallery.id)
                .where(
                    Gallery.owner_id == owner_id,
                    Gallery.is_deleted.is_(False),
                    Gallery.project_id.is_not(None),
                )
                .group_by(Gallery.project_id)
                .subquery()
            )
            stmt = stmt.outerjoin(project_stats, project_stats.c.project_id == Project.id)
            order_by_clauses = self._build_project_order_clauses(
                sort_by,
                order,
                photo_count_column=project_stats.c.photo_count,
                total_size_column=project_stats.c.total_size_bytes,
            )
        else:
            order_by_clauses = self._build_project_order_clauses(sort_by, order)

        stmt = stmt.order_by(*order_by_clauses).offset((page - 1) * size).limit(size)
        projects = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read((projects, total))

    async def reorder_projects(self, owner_id: uuid.UUID, ordered_project_ids: list[uuid.UUID]) -> None:
        # Gallery creation holds the project before inserting its owner FK.
        # Never wait for a project while holding its owner.
        stmt = (
            select(Project)
            .where(
                Project.owner_id == owner_id,
                Project.is_deleted.is_(False),
            )
            .order_by(Project.id)
            .with_for_update()
        )
        while True:
            projects = list((await self.db.scalars(stmt.execution_options(populate_existing=True))).all())
            await self._lock_project_order(owner_id)
            count = select(func.count()).select_from(Project).where(Project.owner_id == owner_id, Project.is_deleted.is_(False))
            if len(projects) == await self.db.scalar(count):
                break
            await self.db.rollback()
        projects.sort(key=lambda project: (project.manual_order, project.created_at, project.id))
        projects_by_id = {project.id: project for project in projects}
        requested_ids = set(ordered_project_ids)

        if not requested_ids.issubset(projects_by_id):
            raise ValueError("Project list contains missing or unowned projects")

        occupied_positions = [index for index, project in enumerate(projects) if project.id in requested_ids]
        if len(occupied_positions) != len(ordered_project_ids):
            raise ValueError("Project list must contain unique project ids")

        reordered_projects = list(projects)
        for index, project_id in zip(occupied_positions, ordered_project_ids, strict=True):
            reordered_projects[index] = projects_by_id[project_id]

        for index, project in enumerate(reordered_projects):
            project.manual_order = index

        try:
            await self.db.commit()
        except Exception:
            await self.db.rollback()
            raise

    async def get_project_by_id_and_owner(self, project_id: uuid.UUID, owner_id: uuid.UUID) -> Project | None:
        stmt = select(Project).where(Project.id == project_id, Project.owner_id == owner_id, Project.is_deleted.is_(False))
        project = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(project)

    async def update_project(
        self,
        project_id: uuid.UUID,
        owner_id: uuid.UUID,
        *,
        name: str | None = None,
        shooting_date: date | None = None,
        cover_photo_id: Any = _UNSET,
        cover_focal_x: float | None = None,
        cover_focal_y: float | None = None,
        cover_display_option: CoverDisplayOption | None = None,
        public_photo_spacing: PhotoSpacing | None = None,
        public_color_scheme: PublicColorScheme | None = None,
        title_font: TitleFont | None = None,
        title_position: TitlePosition | None = None,
    ) -> Project | None:
        if isinstance(cover_photo_id, uuid.UUID):
            # Match account deletion and media cleanup: gallery, photo, project.
            gallery_id = await self.db.scalar(
                select(Gallery.id)
                .join(Photo, Photo.gallery_id == Gallery.id)
                .where(Photo.id == cover_photo_id, Gallery.project_id == project_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False))
                .with_for_update(of=Gallery, read=True)
            )
            cover = select(Photo.id).where(Photo.id == cover_photo_id, Photo.gallery_id == gallery_id, Photo.multipart_operation.is_distinct_from("cleaning")).with_for_update(read=True)
            if gallery_id is None or await self.db.scalar(cover) is None:
                await self._finish_read(None)
                return None

        project = await self.db.scalar(
            select(Project).where(Project.id == project_id, Project.owner_id == owner_id, Project.is_deleted.is_(False)).with_for_update().execution_options(populate_existing=True)
        )
        if project is None:
            await self._finish_read(None)
            return None

        updated = False
        if name is not None:
            project.name = name
            updated = True
        if shooting_date is not None:
            project.shooting_date = shooting_date
            updated = True
        if cover_photo_id is not _UNSET:
            project.cover_photo_id = cover_photo_id
            updated = True
        if cover_focal_x is not None:
            project.cover_focal_x = cover_focal_x
            updated = True
        if cover_focal_y is not None:
            project.cover_focal_y = cover_focal_y
            updated = True
        if cover_display_option is not None:
            project.cover_display_option = cover_display_option.value
            updated = True
        if public_photo_spacing is not None:
            project.public_photo_spacing = public_photo_spacing.value
            updated = True
        if public_color_scheme is not None:
            project.public_color_scheme = public_color_scheme.value
            updated = True
        if title_font is not None:
            project.title_font = title_font.value
            updated = True
        if title_position is not None:
            project.title_position = title_position.value
            updated = True

        if updated:
            # The locked row already has all response fields; a concurrent
            # account deletion can remove it as soon as commit releases the locks.
            await self.db.commit()
        else:
            await self._finish_read(None)
        return project

    async def get_project_photos(
        self,
        project_id: uuid.UUID,
        owner_id: uuid.UUID,
        limit: int,
        offset: int,
        listed_only: bool = False,
    ) -> tuple[list[Photo], int]:
        base_filters = [
            Gallery.project_id == project_id,
            Gallery.owner_id == owner_id,
            Gallery.is_deleted.is_(False),
        ]
        if listed_only:
            base_filters.append(Gallery.project_visibility == ProjectVisibility.LISTED.value)
        count_stmt = select(func.count()).select_from(Photo).join(Photo.gallery).where(*base_filters)
        total = int((await self.db.execute(count_stmt)).scalar() or 0)

        stmt = select(Photo).join(Photo.gallery).where(*base_filters).order_by(Gallery.project_position.asc(), Photo.display_name.asc(), Photo.id.asc()).offset(offset).limit(limit)
        photos = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read((photos, total))

    async def get_project_publication_photos(self, project_id: uuid.UUID, owner_id: uuid.UUID, *, limit: int) -> tuple[list[Photo], int]:
        """Find eligible images across all live galleries and count prepared images."""
        filters = [
            Gallery.project_id == project_id,
            Gallery.owner_id == owner_id,
            Gallery.is_deleted.is_(False),
            Photo.status == PhotoUploadStatus.SUCCESSFUL,
            Photo.media_type == MediaType.IMAGE.value,
        ]
        prepared_stmt = select(func.count()).select_from(Photo).join(Photo.gallery).where(*filters, Photo.publication_object_key.is_not(None), Photo.publication_file_size.is_not(None))
        prepared_count = int((await self.db.execute(prepared_stmt)).scalar() or 0)
        stmt = (
            select(Photo)
            .join(Photo.gallery)
            .where(*filters, Photo.publication_object_key.is_(None), Photo.publication_file_size.is_(None), Photo.rotation_status.not_in(("pending", "processing")))
            .order_by(Gallery.project_position.asc(), Photo.display_name.asc(), Photo.id.asc())
            .limit(limit)
        )
        photos = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read((photos, prepared_count))

    async def get_photo_by_id_for_project(
        self,
        project_id: uuid.UUID,
        photo_id: uuid.UUID,
        *,
        owner_id: uuid.UUID | None = None,
        listed_only: bool = False,
    ) -> Photo | None:
        """Fetch a photo belonging to a gallery of the given project.

        When *listed_only* is True, photos from ``direct_only`` galleries
        are excluded (used for public-share cover resolution).
        """
        filters = [
            Gallery.project_id == project_id,
            Gallery.is_deleted.is_(False),
            Photo.id == photo_id,
        ]
        if owner_id is not None:
            filters.append(Gallery.owner_id == owner_id)
        if listed_only:
            filters.append(Gallery.project_visibility == ProjectVisibility.LISTED.value)
        stmt = select(Photo).join(Photo.gallery).where(*filters)
        photo = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(photo)

    async def delete_project(self, project_id: uuid.UUID, owner_id: uuid.UUID) -> list[uuid.UUID] | None:
        members = select(Gallery).where(Gallery.project_id == project_id, Gallery.owner_id == owner_id, Gallery.is_deleted.is_(False))
        parent = select(Project).where(Project.id == project_id, Project.owner_id == owner_id, Project.is_deleted.is_(False))
        # Lock galleries first: photo deletion may clear the project cover via
        # its FK. A concurrent insert can finish while we wait for the project.
        # Restart rather than waiting for a new gallery under the parent lock.
        while True:
            galleries = (await self.db.scalars(members.order_by(Gallery.id).with_for_update())).all()
            project = await self.db.scalar(parent.with_for_update())
            if project is None:
                await self._finish_read(None)
                return None
            gallery_ids = [gallery.id for gallery in galleries]
            if len(galleries) == await self.db.scalar(select(func.count()).select_from(members.subquery())):
                break
            await self.db.rollback()
        await self.db.execute(
            delete(ShareLink).where(
                ShareLink.project_id == project_id,
                ShareLink.scope_type == ShareScopeType.PROJECT.value,
            )
        )
        for gallery in galleries:
            gallery.is_deleted = True
        project.is_deleted = True
        await enqueue_gallery_cleanup(self.db, gallery_ids)
        await self.db.commit()
        return gallery_ids

    async def get_project_folders_by_owner(self, project_id: uuid.UUID, owner_id: uuid.UUID) -> list[Gallery]:
        stmt = (
            select(Gallery)
            .where(
                Gallery.project_id == project_id,
                Gallery.owner_id == owner_id,
                Gallery.is_deleted.is_(False),
            )
            .order_by(Gallery.project_position.asc(), Gallery.created_at.asc(), Gallery.id.asc())
        )
        galleries = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(galleries)

    async def get_project_entry_gallery(
        self,
        project_id: uuid.UUID,
        *,
        owner_id: uuid.UUID | None = None,
        listed_only: bool = False,
    ) -> Gallery | None:
        filters = [
            Gallery.project_id == project_id,
            Gallery.is_deleted.is_(False),
        ]
        if owner_id is not None:
            filters.append(Gallery.owner_id == owner_id)
        if listed_only:
            filters.append(Gallery.project_visibility == ProjectVisibility.LISTED.value)

        stmt = select(Gallery).where(*filters).order_by(Gallery.project_position.asc(), Gallery.created_at.asc(), Gallery.id.asc()).limit(1)
        gallery = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(gallery)

    async def get_project_folder_count(self, project_id: uuid.UUID, *, listed_only: bool) -> int:
        filters = [Gallery.project_id == project_id, Gallery.is_deleted.is_(False)]
        if listed_only:
            filters.append(Gallery.project_visibility == ProjectVisibility.LISTED.value)
        stmt = select(func.count()).select_from(Gallery).where(*filters)
        count = int((await self.db.execute(stmt)).scalar() or 0)
        return await self._finish_read(count)

    async def get_project_total_photo_count(self, project_id: uuid.UUID, *, listed_only: bool) -> int:
        filters = [Gallery.project_id == project_id, Gallery.is_deleted.is_(False)]
        if listed_only:
            filters.append(Gallery.project_visibility == ProjectVisibility.LISTED.value)
        stmt = select(func.count()).select_from(Photo).join(Photo.gallery).where(*filters)
        count = int((await self.db.execute(stmt)).scalar() or 0)
        return await self._finish_read(count)

    async def get_project_total_size(self, project_id: uuid.UUID, *, listed_only: bool) -> int:
        filters = [Gallery.project_id == project_id, Gallery.is_deleted.is_(False)]
        if listed_only:
            filters.append(Gallery.project_visibility == ProjectVisibility.LISTED.value)
        stmt = select(func.coalesce(func.sum(Photo.file_size), 0)).select_from(Photo).join(Photo.gallery).where(*filters)
        total_size = int((await self.db.execute(stmt)).scalar() or 0)
        return await self._finish_read(total_size)

    async def has_active_share_links(self, project_id: uuid.UUID) -> bool:
        now = datetime.now(UTC).replace(tzinfo=None)
        stmt = (
            select(func.count())
            .select_from(ShareLink)
            .where(
                ShareLink.project_id == project_id,
                ShareLink.scope_type == ShareScopeType.PROJECT.value,
                ShareLink.is_active.is_(True),
                or_(ShareLink.expires_at.is_(None), ShareLink.expires_at > now),
            )
        )
        count = int((await self.db.execute(stmt)).scalar() or 0)
        return await self._finish_read(count > 0)

    async def get_recent_project_thumbnail_keys(self, project_id: uuid.UUID, *, listed_only: bool, limit: int = 3) -> list[str]:
        keys_by_project = await self.get_recent_project_thumbnail_keys_by_project_ids(
            [project_id],
            listed_only=listed_only,
            limit=limit,
        )
        return keys_by_project.get(project_id, [])

    async def get_visible_project_folders(self, project_id: uuid.UUID, limit: int | None = None, offset: int = 0) -> list[Gallery]:
        stmt = (
            select(Gallery)
            .where(
                Gallery.project_id == project_id,
                Gallery.is_deleted.is_(False),
                Gallery.project_visibility == ProjectVisibility.LISTED.value,
            )
            .order_by(Gallery.project_position.asc(), Gallery.created_at.asc(), Gallery.id.asc())
            .offset(offset)
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        galleries = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(galleries)

    async def get_visible_project_gallery_by_id(self, project_id: uuid.UUID, gallery_id: uuid.UUID) -> Gallery | None:
        stmt = select(Gallery).where(
            Gallery.id == gallery_id,
            Gallery.project_id == project_id,
            Gallery.is_deleted.is_(False),
            Gallery.project_visibility == ProjectVisibility.LISTED.value,
        )
        gallery = (await self.db.execute(stmt)).scalar_one_or_none()
        return await self._finish_read(gallery)

    async def get_project_folders_for_projects(self, project_ids: list[uuid.UUID]) -> list[Gallery]:
        if not project_ids:
            return await self._finish_read([])

        stmt = (
            select(Gallery)
            .where(
                Gallery.project_id.in_(project_ids),
                Gallery.is_deleted.is_(False),
            )
            .order_by(Gallery.project_id.asc(), Gallery.project_position.asc(), Gallery.created_at.asc(), Gallery.id.asc())
        )
        galleries = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(galleries)

    async def get_active_share_project_ids(self, project_ids: list[uuid.UUID]) -> set[uuid.UUID]:
        if not project_ids:
            return await self._finish_read(set())

        now = datetime.now(UTC).replace(tzinfo=None)
        stmt = (
            select(ShareLink.project_id)
            .where(
                ShareLink.project_id.in_(project_ids),
                ShareLink.scope_type == ShareScopeType.PROJECT.value,
                ShareLink.is_active.is_(True),
                or_(ShareLink.expires_at.is_(None), ShareLink.expires_at > now),
            )
            .group_by(ShareLink.project_id)
        )
        project_id_set = {project_id for project_id in (await self.db.execute(stmt)).scalars().all() if project_id is not None}
        return await self._finish_read(project_id_set)

    async def get_project_share_summaries(
        self,
        project_ids: list[uuid.UUID],
    ) -> dict[uuid.UUID, tuple[int, uuid.UUID | None, datetime | None]]:
        if not project_ids:
            return await self._finish_read({})

        now = datetime.now(UTC).replace(tzinfo=None)
        ranked_share_links = (
            select(
                ShareLink.project_id.label("project_id"),
                ShareLink.id.label("share_link_id"),
                func.count(ShareLink.id).over(partition_by=ShareLink.project_id).label("active_count"),
                func.max(ShareLink.updated_at).over(partition_by=ShareLink.project_id).label("last_activity_at"),
                func.row_number()
                .over(
                    partition_by=ShareLink.project_id,
                    order_by=(ShareLink.created_at.desc(), ShareLink.id.desc()),
                )
                .label("row_number"),
            )
            .where(
                ShareLink.project_id.in_(project_ids),
                ShareLink.scope_type == ShareScopeType.PROJECT.value,
                ShareLink.is_active.is_(True),
                or_(ShareLink.expires_at.is_(None), ShareLink.expires_at > now),
            )
            .subquery()
        )
        stmt = select(
            ranked_share_links.c.project_id,
            ranked_share_links.c.active_count,
            ranked_share_links.c.share_link_id,
            ranked_share_links.c.last_activity_at,
        ).where(ranked_share_links.c.row_number == 1)
        summaries: dict[uuid.UUID, tuple[int, uuid.UUID | None, datetime | None]] = {
            project_id: (int(active_count), share_link_id, last_activity_at)
            for project_id, active_count, share_link_id, last_activity_at in (await self.db.execute(stmt)).all()
            if project_id is not None
        }
        return await self._finish_read(summaries)

    async def get_project_last_photo_activity(
        self,
        project_ids: list[uuid.UUID],
    ) -> dict[uuid.UUID, datetime]:
        if not project_ids:
            return await self._finish_read({})

        # The maximum of per-gallery index endpoints is the project-wide maximum.
        latest_gallery_upload = select(Photo.uploaded_at).where(Photo.gallery_id == Gallery.id).order_by(Photo.uploaded_at.desc()).limit(1).correlate(Gallery).scalar_subquery()
        stmt = select(Gallery.project_id, func.max(latest_gallery_upload)).where(Gallery.project_id.in_(project_ids), Gallery.is_deleted.is_(False)).group_by(Gallery.project_id)
        activity_by_project = {project_id: activity_at for project_id, activity_at in (await self.db.execute(stmt)).all() if project_id is not None and activity_at is not None}
        return await self._finish_read(activity_by_project)

    async def get_recent_project_thumbnail_keys_by_project_ids(
        self,
        project_ids: list[uuid.UUID],
        *,
        listed_only: bool = False,
        limit: int = 3,
    ) -> dict[uuid.UUID, list[str]]:
        if not project_ids or limit <= 0:
            return await self._finish_read({})

        filters: list[ColumnElement[bool]] = [
            Gallery.project_id.in_(project_ids),
            Gallery.is_deleted.is_(False),
        ]
        if listed_only:
            filters.append(Gallery.project_visibility == ProjectVisibility.LISTED.value)

        # Walk each gallery's upload index only until its newest eligible photo.
        latest_thumbnail = (
            select(Photo.thumbnail_object_key)
            .where(Photo.gallery_id == Gallery.id, Photo.thumbnail_object_key.is_not(None), Photo.status == PhotoUploadStatus.SUCCESSFUL)
            .order_by(Photo.uploaded_at.desc(), Photo.id.desc())
            .limit(1)
            .correlate(Gallery)
            .lateral()
        )

        ranked_thumbnails = (
            select(
                Gallery.project_id,
                latest_thumbnail.c.thumbnail_object_key,
                func.row_number()
                .over(
                    partition_by=Gallery.project_id,
                    order_by=(Gallery.project_position.asc(), Gallery.id.asc()),
                )
                .label("project_rank"),
            )
            .select_from(Gallery)
            .join(latest_thumbnail, true())
            .where(*filters)
            .subquery()
        )
        stmt = (
            select(ranked_thumbnails.c.project_id, ranked_thumbnails.c.thumbnail_object_key)
            .where(ranked_thumbnails.c.project_rank <= limit)
            .order_by(
                ranked_thumbnails.c.project_id,
                ranked_thumbnails.c.project_rank,
            )
        )

        thumbnail_keys_by_project: dict[uuid.UUID, list[str]] = {}
        for project_id, thumbnail_key in (await self.db.execute(stmt)).all():
            if project_id is None or not thumbnail_key:
                continue
            thumbnail_keys_by_project.setdefault(project_id, []).append(thumbnail_key)
        return await self._finish_read(thumbnail_keys_by_project)

    async def create_project_sharelink(
        self,
        project_id: uuid.UUID,
        expires_at: datetime | None,
        *,
        label: str | None = None,
        is_active: bool = True,
        password_hash: str | None = None,
    ) -> ShareLink:
        sharelink = ShareLink(
            project_id=project_id,
            scope_type=ShareScopeType.PROJECT.value,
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

    async def get_sharelinks_by_project(self, project_id: uuid.UUID, owner_id: uuid.UUID) -> list[ShareLink]:
        stmt = (
            select(ShareLink)
            .join(ShareLink.project)
            .where(
                ShareLink.project_id == project_id,
                ShareLink.scope_type == ShareScopeType.PROJECT.value,
                Project.owner_id == owner_id,
                Project.is_deleted.is_(False),
            )
            .order_by(ShareLink.created_at.desc())
        )
        sharelinks = list((await self.db.execute(stmt)).scalars().all())
        return await self._finish_read(sharelinks)

    async def update_project_sharelink(
        self,
        sharelink_id: uuid.UUID,
        project_id: uuid.UUID,
        owner_id: uuid.UUID,
        *,
        label: str | None = None,
        expires_at: datetime | None = None,
        is_active: bool | None = None,
        password_hash: str | None = None,
        password_clear: bool | None = None,
        fields_set: set[str],
    ) -> ShareLink | None:
        project = await self.get_project_by_id_and_owner(project_id, owner_id)
        if not project:
            return None

        stmt = select(ShareLink).where(
            ShareLink.id == sharelink_id,
            ShareLink.project_id == project_id,
            ShareLink.scope_type == ShareScopeType.PROJECT.value,
        )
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

    async def delete_project_sharelink(self, sharelink_id: uuid.UUID, project_id: uuid.UUID, owner_id: uuid.UUID) -> bool:
        project = await self.get_project_by_id_and_owner(project_id, owner_id)
        if not project:
            return False
        stmt = select(ShareLink).where(
            ShareLink.id == sharelink_id,
            ShareLink.project_id == project_id,
            ShareLink.scope_type == ShareScopeType.PROJECT.value,
        )
        sharelink = (await self.db.execute(stmt)).scalar_one_or_none()
        if not sharelink:
            return False
        await self.db.delete(sharelink)
        await self.db.commit()
        return True
