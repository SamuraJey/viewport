from collections.abc import Sequence
from dataclasses import dataclass
from typing import cast
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import and_, case, func, select
from sqlalchemy.sql.elements import ColumnElement

from viewport.downloads import DownloadEntry, DownloadSource, build_download_entries
from viewport.models.gallery import Gallery, MediaType, Photo, PhotoUploadStatus, ProjectVisibility
from viewport.photo_rotation import ROTATION_PENDING_STATUSES
from viewport.repositories.base_repository import BaseRepository
from viewport.schemas.download import DownloadEstimateResponse, DownloadQuality


@dataclass(frozen=True, slots=True, kw_only=True)
class DownloadScope:
    """Owner gallery/selection, direct gallery share, or listed galleries under a project share."""

    gallery_id: UUID | None = None
    owner_id: UUID | None = None
    selected_ids: Sequence[UUID] | None = None
    project_id: UUID | None = None

    def __post_init__(self) -> None:
        if self.gallery_id is None and self.project_id is None:
            raise ValueError("A download scope requires a gallery or project")
        if self.owner_id is not None and (self.gallery_id is None or self.project_id is not None):
            raise ValueError("Owner downloads require a gallery, not a project")
        if self.selected_ids is not None and self.owner_id is None:
            raise ValueError("Selected downloads require a gallery owner")


@dataclass(frozen=True, slots=True)
class DownloadArchive:
    entries: list[DownloadEntry]
    gallery_name: str | None = None


def _gallery_filters(scope: DownloadScope) -> list[ColumnElement[bool]]:
    filters: list[ColumnElement[bool]] = [Gallery.is_deleted.is_(False)]
    if scope.gallery_id is not None:
        filters.append(Gallery.id == scope.gallery_id)
    if scope.owner_id is not None:
        filters.append(Gallery.owner_id == scope.owner_id)
    if scope.project_id is not None:
        filters.extend((Gallery.project_id == scope.project_id, Gallery.project_visibility == ProjectVisibility.LISTED.value))
    return filters


def _missing_publication() -> ColumnElement[bool]:
    # The database constrains a non-null publication key to a positive size.
    return Photo.publication_object_key.is_(None) | (Photo.publication_object_key == "")


def _ensure_rotation_ready(rotation_pending: bool) -> None:
    if rotation_pending:
        raise HTTPException(status_code=409, detail="Photo rotations are still saving")


def _ensure_available(count: int, missing_publication: bool) -> None:
    if not count:
        raise HTTPException(status_code=404, detail="No photos found")
    if missing_publication:
        raise HTTPException(status_code=409, detail="Publication files are not ready")


def _require_selected(count: int, selected: Sequence[UUID]) -> None:
    if count != len(selected):
        raise HTTPException(status_code=404, detail="One or more selected photos were not found")


class DownloadRepository(BaseRepository):
    async def _require_gallery(self, scope: DownloadScope) -> str | None:
        if scope.owner_id is None and (scope.gallery_id is None or scope.project_id is None):
            return None
        name = (await self.db.execute(select(Gallery.name).where(*_gallery_filters(scope)))).scalar_one_or_none()
        if name is None:
            await self._finish_read(None)
            raise HTTPException(status_code=404, detail="Gallery not found")
        return name

    async def estimate(self, scope: DownloadScope, *, include_videos: bool) -> DownloadEstimateResponse:
        await self._require_gallery(scope)
        successful = Photo.status == PhotoUploadStatus.SUCCESSFUL
        is_video = Photo.media_type == MediaType.VIDEO.value
        selected = list(dict.fromkeys(scope.selected_ids)) if scope.selected_ids is not None else None
        # Selected IDs must match before eligibility is applied, including unfinished photos.
        where = successful if selected is None else Photo.id.in_(selected)
        images = ~is_video if selected is None else and_(successful, ~is_video)
        videos = is_video if selected is None else and_(successful, is_video)
        included = successful if include_videos else images
        cols = [
            func.count().filter(images).label("image_count"),
            func.count().filter(videos).label("available_video_count"),
            func.sum(Photo.file_size).filter(included).label("original_size"),
            func.sum(case((is_video, Photo.file_size), else_=Photo.publication_file_size)).filter(included).label("publication_size"),
            func.count().filter(and_(images, _missing_publication())).label("publication_pending"),
        ]
        if scope.owner_id is not None:
            cols.append(func.bool_or(Photo.rotation_status.in_(ROTATION_PENDING_STATUSES)).filter(included).label("rotation_pending"))
        if selected is not None:
            cols.append(func.count().label("matched_count"))
        stmt = select(*cols).select_from(Photo).join(Photo.gallery).where(*_gallery_filters(scope), where)
        row = await self._finish_read((await self.db.execute(stmt)).one())
        if selected is not None:
            _require_selected(row.matched_count, selected)
        if scope.owner_id is not None:
            _ensure_rotation_ready(row.rotation_pending)
        return DownloadEstimateResponse(
            image_count=row.image_count,
            video_count=row.available_video_count if include_videos else 0,
            available_video_count=row.available_video_count,
            original_size_bytes=row.original_size or 0,
            publication_size_bytes=None if row.publication_pending else row.publication_size or 0,
            publication_pending_count=row.publication_pending,
        )

    async def check(self, scope: DownloadScope, *, quality: DownloadQuality, include_videos: bool) -> None:
        """Public HEAD needs availability only; it never sorts, allocates names or contacts S3."""
        await self._require_gallery(scope)
        where = [*_gallery_filters(scope), Photo.status == PhotoUploadStatus.SUCCESSFUL]
        is_video = Photo.media_type == MediaType.VIDEO.value
        if not include_videos:
            where.append(~is_video)
        if quality == DownloadQuality.ORIGINAL:
            stmt = select(Photo.id).join(Photo.gallery).where(*where).limit(1)
            present = await self._finish_read((await self.db.execute(stmt)).scalar_one_or_none())
            _ensure_available(int(present is not None), False)
        else:
            availability = select(func.count(), func.bool_or(and_(~is_video, _missing_publication()))).select_from(Photo).join(Photo.gallery).where(*where)
            count, missing = await self._finish_read((await self.db.execute(availability)).one())
            _ensure_available(count, missing)

    async def entries(self, scope: DownloadScope, *, quality: DownloadQuality, include_videos: bool) -> DownloadArchive:
        gallery_name = await self._require_gallery(scope)
        project_archive = scope.project_id is not None and scope.gallery_id is None
        public_direct_gallery = scope.owner_id is None and scope.project_id is None
        selected = list(dict.fromkeys(scope.selected_ids)) if scope.selected_ids is not None else None
        is_video = Photo.media_type == MediaType.VIDEO.value
        if quality == DownloadQuality.PUBLICATION:
            key = case((is_video, Photo.object_key), else_=Photo.publication_object_key)
        else:
            key = case((is_video, Photo.object_key), else_=func.coalesce(func.nullif(Photo.rotated_object_key, ""), Photo.object_key))
        cols = [Photo.id, Photo.display_name, key.label("delivery_key"), Photo.media_type]
        if scope.owner_id is not None:
            cols.append(Photo.rotation_status)
        if quality == DownloadQuality.PUBLICATION:
            cols.append(and_(~is_video, _missing_publication()).label("missing_publication"))
        if project_archive:
            cols.extend((Photo.gallery_id, Gallery.name.label("gallery_name")))
        where = _gallery_filters(scope)
        order_by: list[ColumnElement] = []
        if selected is not None:
            cols.append(Photo.status)
            where.append(Photo.id.in_(selected))
        else:
            where.append(Photo.status == PhotoUploadStatus.SUCCESSFUL)
            if not include_videos:
                where.append(~is_video)
            if project_archive:
                order_by.extend((Gallery.project_position.asc(), Gallery.created_at.asc(), Gallery.id.asc()))
            if scope.owner_id is not None:
                order_by.append(Photo.display_name.asc())
            else:
                order_by.extend((func.lower(Photo.display_name).asc(), Photo.id.asc()))
        stmt = select(*cols).select_from(Photo).join(Photo.gallery).where(*where).order_by(*order_by)
        rows = await self._finish_read((await self.db.execute(stmt)).all())
        if selected is not None:
            _require_selected(len(rows), selected)
            by_id = {row.id: row for row in rows if row.status == PhotoUploadStatus.SUCCESSFUL and (include_videos or row.media_type != MediaType.VIDEO.value)}
            rows = [by_id[photo_id] for photo_id in selected if photo_id in by_id]
        elif public_direct_gallery:
            # Preserve direct shares' Python Unicode ordering with database order for ties.
            cast(list, rows).sort(key=lambda row: row.display_name.lower())
        if scope.owner_id is not None:
            _ensure_rotation_ready(any(row.rotation_status in ROTATION_PENDING_STATUSES for row in rows))
        _ensure_available(len(rows), quality == DownloadQuality.PUBLICATION and any(row.missing_publication for row in rows))
        sources = (DownloadSource(row.id, row.display_name, row.delivery_key, row.media_type, (row.gallery_id, row.gallery_name) if project_archive else None) for row in rows)
        return DownloadArchive(build_download_entries(sources, quality), gallery_name)
