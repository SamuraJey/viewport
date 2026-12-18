import contextlib
from dataclasses import dataclass
from datetime import date, datetime

from botocore.exceptions import BotoCoreError, ClientError

from viewport.filename_utils import build_content_disposition
from viewport.logger import logger
from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus
from viewport.models.project import Project
from viewport.photo_rotation import get_photo_delivery_key
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.gallery_stats import GalleryPhotoStats
from viewport.repositories.project_repository import ProjectRepository
from viewport.repositories.sharelink_repository import ShareLinkRepository
from viewport.s3_service import AsyncS3Client
from viewport.schemas.gallery import GalleryPhotoSortBy, SortOrder
from viewport.schemas.public import MediaCover, MediaStatus, MediaType, PublicPhoto


def _resolve_public_sorting(gallery: Gallery) -> tuple[GalleryPhotoSortBy, SortOrder]:
    sort_by = GalleryPhotoSortBy.ORIGINAL_FILENAME
    sort_order = SortOrder.ASC

    with contextlib.suppress(ValueError):
        sort_by = GalleryPhotoSortBy(getattr(gallery, "public_sort_by", sort_by.value))
    with contextlib.suppress(ValueError):
        sort_order = SortOrder(getattr(gallery, "public_sort_order", sort_order.value))

    return sort_by, sort_order


def _date_str(*candidates: date | datetime | None) -> str:
    for candidate in candidates:
        if candidate:
            return candidate.strftime("%d.%m.%Y")
    return ""


def _is_public_media_ready(photo: Photo) -> bool:
    return bool(photo.status == PhotoUploadStatus.SUCCESSFUL and photo.thumbnail_object_key and (photo.media_type != MediaType.VIDEO.value or photo.playback_object_key))


async def _sign_cover(photo: Photo, s3_client: AsyncS3Client, *, full_urls: dict[str, str] | None = None, thumbnails: dict[str, str] | None = None) -> MediaCover | None:
    playback = photo.playback_object_key if photo.media_type == MediaType.VIDEO.value else None
    key = playback or get_photo_delivery_key(photo)
    disposition = build_content_disposition(photo.display_name, disposition_type="inline")
    if full_urls is None or thumbnails is None:
        full_urls = thumbnails = await s3_client.generate_presigned_urls_batch_for_dispositions({key: disposition, photo.thumbnail_object_key: None})
    try:
        full = full_urls.get(key) or await s3_client.generate_presigned_url_async(key, response_content_disposition=disposition)
        thumbnail = thumbnails.get(photo.thumbnail_object_key) or await s3_client.generate_presigned_url_async(photo.thumbnail_object_key)
    except (ClientError, BotoCoreError) as exc:
        logger.warning("Failed to presign cover %s: %s", photo.id, exc)
        return None
    if not full or not thumbnail:
        return None
    return MediaCover(photo_id=str(photo.id), media_type=MediaType(photo.media_type), full_url=full, thumbnail_url=thumbnail, playback_url=full if playback else None, filename=photo.display_name)


@dataclass(slots=True)
class GalleryMedia:
    photos: list[PublicPhoto]
    stats: GalleryPhotoStats
    cover: MediaCover | None
    automatic_cover: MediaCover | None


async def gallery_media(
    gallery: Gallery, repo: ShareLinkRepository, s3_client: AsyncS3Client, *, limit: int | None, offset: int, override_cover: MediaCover | None = None, include_automatic: bool = False
) -> GalleryMedia:
    sort_by, order = _resolve_public_sorting(gallery)
    photo_stats = await repo.get_photo_stats_by_gallery(gallery.id, status=PhotoUploadStatus.SUCCESSFUL)
    photos_to_process = await repo.get_photos_by_gallery_id(
        gallery_id=gallery.id,
        limit=limit,
        offset=offset,
        sort_by=sort_by,
        order=order,
        status=PhotoUploadStatus.SUCCESSFUL,
    )
    photos_to_process = [photo for photo in photos_to_process if _is_public_media_ready(photo)]
    # Collect keys for batch presigning
    thumbnail_keys = [photo.thumbnail_object_key for photo in photos_to_process]

    # Build disposition map: for videos use playback key, for images use object key
    full_dispositions: dict[str, str] = {}
    for photo in photos_to_process:
        if photo.media_type == MediaType.VIDEO.value and photo.playback_object_key:
            full_key = photo.playback_object_key
        else:
            full_key = get_photo_delivery_key(photo)
        full_dispositions[full_key] = build_content_disposition(photo.display_name, disposition_type="inline")

    thumb_url_map = await s3_client.generate_presigned_urls_batch(thumbnail_keys)
    full_url_map = await s3_client.generate_presigned_urls_batch_for_dispositions(full_dispositions)

    photo_list = []
    for photo in photos_to_process:
        thumb_url = thumb_url_map.get(photo.thumbnail_object_key, "")

        if photo.media_type == MediaType.VIDEO.value and photo.playback_object_key:
            presigned_url = full_url_map.get(photo.playback_object_key, "")
            playback_url = presigned_url
        else:
            presigned_url = full_url_map.get(get_photo_delivery_key(photo), "")
            playback_url = None

        if presigned_url and thumb_url:
            photo_list.append(
                PublicPhoto(
                    photo_id=str(photo.id),
                    media_type=MediaType(photo.media_type),
                    thumbnail_url=thumb_url,
                    full_url=presigned_url,
                    playback_url=playback_url,
                    filename=photo.display_name,
                    duration_ms=photo.duration_ms,
                    width=photo.width,
                    height=photo.height,
                    status=MediaStatus.SUCCESSFUL,
                    processing_error=photo.processing_error,
                )
            )

    if override_cover is not None:
        return GalleryMedia(photo_list, photo_stats, override_cover, None)

    selected = None
    if gallery.cover_photo_id:
        selected = next((photo for photo in photos_to_process if photo.id == gallery.cover_photo_id), None)
        if selected is None:
            selected = await repo.get_photo_by_id_and_gallery(gallery.cover_photo_id, gallery.id)
        if selected and not _is_public_media_ready(selected):
            selected = None
    first = None
    if selected is None or include_automatic:
        if photos_to_process and offset == 0:
            first = photos_to_process[0]
        elif photo_stats.photo_count:
            candidates = await repo.get_photos_by_gallery_id(gallery_id=gallery.id, limit=1, offset=0, sort_by=sort_by, order=order, status=PhotoUploadStatus.SUCCESSFUL)
            first = next((item for item in candidates if _is_public_media_ready(item)), None)
    automatic = await _sign_cover(first, s3_client, full_urls=full_url_map, thumbnails=thumb_url_map) if first else None
    cover = automatic
    if selected and (not first or first.id != selected.id):
        cover = await _sign_cover(selected, s3_client, full_urls=full_url_map, thumbnails=thumb_url_map)
    return GalleryMedia(photo_list, photo_stats, cover, automatic)


async def _build_project_cover(
    *,
    gallery: Gallery | None,
    gallery_repo: GalleryRepository,
    s3_client: AsyncS3Client,
) -> MediaCover | None:
    if gallery is None:
        return None

    cover_photo = None
    if gallery.cover_photo_id:
        cover_photo = await gallery_repo.get_photo_by_id_and_gallery(gallery.cover_photo_id, gallery.id)

    # Exclude incomplete media, including videos without a web-playable derivative.
    if cover_photo and not _is_public_media_ready(cover_photo):
        cover_photo = None

    if cover_photo is None:
        recent_photos = await gallery_repo.get_photos_by_gallery_id(gallery.id)
        # Pick first complete, publicly playable media item.
        cover_photo = next(
            (photo for photo in recent_photos if _is_public_media_ready(photo)),
            None,
        )

    if cover_photo is None or not cover_photo.thumbnail_object_key:
        return None

    return await _sign_cover(cover_photo, s3_client)


async def project_covers(
    project: Project, galleries: list[Gallery], project_repo: ProjectRepository, gallery_repo: GalleryRepository, s3_client: AsyncS3Client, *, include_automatic: bool = False
) -> tuple[MediaCover | None, MediaCover | None]:
    selected = None
    if project.cover_photo_id:
        selected = await project_repo.get_photo_by_id_for_project(project.id, project.cover_photo_id, listed_only=True)
        if selected and not _is_public_media_ready(selected):
            selected = None
    if selected and not include_automatic:
        cover = await _sign_cover(selected, s3_client)
        if cover:
            return cover, None
    automatic = await _build_project_cover(gallery=galleries[0] if galleries else None, gallery_repo=gallery_repo, s3_client=s3_client)
    if selected and include_automatic and (not automatic or str(selected.id) != automatic.photo_id):
        return await _sign_cover(selected, s3_client) or automatic, automatic
    return automatic, automatic
