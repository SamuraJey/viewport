import asyncio
import contextlib
from collections.abc import Iterator
from functools import partial
from uuid import UUID, uuid4

from anyio import CancelScope
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse

from viewport.dependencies import get_download_repository, get_gallery_repository, get_project_repository, get_redis, get_sharelink_repository, get_zip_admission
from viewport.dependencies import get_s3_client as get_async_s3_client
from viewport.downloads import DownloadEntry, build_download_estimate, prepare_download_entries
from viewport.filename_utils import build_content_disposition
from viewport.logger import logger
from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus
from viewport.models.project import Project
from viewport.models.sharelink import ShareLink, ShareScopeType
from viewport.photo_rotation import get_photo_delivery_key
from viewport.repositories.downloads import DownloadRepository, DownloadScope
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.project_repository import ProjectRepository
from viewport.repositories.sharelink_repository import ShareLinkRepository
from viewport.s3_service import AsyncS3Client
from viewport.schemas.download import DownloadEstimateResponse, DownloadQuality
from viewport.schemas.photo import PHOTO_ID_BATCH_MAX
from viewport.schemas.public import (
    MediaStatus,
    MediaType,
    PublicCover,
    PublicGalleryAppearance,
    PublicGalleryResponse,
    PublicPhoto,
    PublicProjectGallery,
    PublicProjectResponse,
    PublicShareResponse,
    PublicShareUnlockRequest,
)
from viewport.services import appearance_preview
from viewport.services.auth_rate_limiter import get_auth_rate_limit_settings, resolve_client_ip
from viewport.services.project_presence import record_project_presence
from viewport.services.redis_service import RedisService
from viewport.services.zip_admission import ZipAdmission, ZipIdentity
from viewport.sharelink_access import PUBLIC_CACHE_CONTROL_HEADERS, get_available_public_sharelink, get_public_request_base_url, get_valid_public_sharelink, unlock_sharelink_password
from viewport.zip_http import (
    PublicZipClient,
    ZipCancel,
    ZipWaitId,
    bind_zip_request,
    prepare_admitted_zip,
    public_zip_download_client,
    public_zip_preflight_client,
    rate_public_zip_estimate,
    zip_preflight,
    zip_request_permit,
)
from viewport.zip_stream import ZipPermit, build_zip_response
from viewport.zip_utils import make_content_disposition_header, sanitize_zip_entry_name

router = APIRouter(prefix="/s", tags=["public"])
PROJECT_VIEW_WINDOW_SECONDS = 120
PROJECT_VIEW_PENDING_SECONDS = 5
PROJECT_VIEW_PENDING_PREFIX = "pending:"


def _resolved_client_ip(request: Request) -> str | None:
    if request.client is None:
        return None
    try:
        return resolve_client_ip(request, get_auth_rate_limit_settings().trusted_proxy_cidrs)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid forwarded client address") from exc


async def _record_project_view(repo: ShareLinkRepository, redis: RedisService | None, share_id: UUID, request: Request) -> None:
    client_ip = _resolved_client_ip(request)
    user_agent = request.headers.get("user-agent")
    visitor_hash = repo.build_visitor_hash(client_ip, user_agent)
    if redis is None or visitor_hash is None:
        await repo.record_view(share_id, ip_address=client_ip, user_agent=user_agent)
        return

    key = f"project-view-window:{share_id}:{visitor_hash}"
    token = f"{PROJECT_VIEW_PENDING_PREFIX}{uuid4().hex}"
    loop = asyncio.get_running_loop()
    deadline = loop.time() + PROJECT_VIEW_PENDING_SECONDS
    retry_delay = 0.025
    acquisition: asyncio.Task[bool | None] | None = None

    try:
        while True:
            current = await redis.get(key)
            if current is None:
                acquisition = asyncio.create_task(redis.set_if_absent(key, token, ex=PROJECT_VIEW_PENDING_SECONDS))
                if await asyncio.shield(acquisition) is not False:
                    break
                acquisition = None
            elif not current.startswith(PROJECT_VIEW_PENDING_PREFIX):
                # Existing keys from the previous release last at most one window.
                return

            remaining = deadline - loop.time()
            if remaining <= 0:
                break
            await asyncio.sleep(min(retry_delay, remaining))
            retry_delay = min(2 * retry_delay, 0.25)

        await repo.record_view(share_id, ip_address=client_ip, user_agent=user_agent)
    except BaseException:
        if acquisition is not None:
            with CancelScope(shield=True):
                # Finish an in-flight SET before trying to release its token.
                with contextlib.suppress(Exception):
                    await acquisition
                await redis.delete_if_value(key, token)
        raise

    if acquisition is not None:
        with CancelScope(shield=True):
            confirmation = asyncio.create_task(redis.set_if_value(key, token, "recorded", ex=PROJECT_VIEW_WINDOW_SECONDS))
            try:
                await asyncio.shield(confirmation)
            finally:
                if not await confirmation:
                    await redis.delete_if_value(key, token)


async def get_valid_sharelink(
    share_id: UUID,
    request: Request,
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
) -> ShareLink:
    """Get active, non-expired sharelink and enforce optional password."""
    return await get_valid_public_sharelink(share_id, repo, request)


@router.post("/{share_id}/unlock", status_code=204)
async def unlock_sharelink(
    share_id: UUID,
    request: Request,
    response: Response,
    payload: PublicShareUnlockRequest | None = None,
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
) -> None:
    """Validate a protected public share password and issue an HttpOnly access cookie."""
    response.headers.update(PUBLIC_CACHE_CONTROL_HEADERS)
    sharelink = await get_available_public_sharelink(share_id, repo)
    await unlock_sharelink_password(sharelink, payload.password if payload is not None else None, request, response)


def _site_url(request: Request) -> str:
    return get_public_request_base_url(request)


def _public_appearance(source: Gallery | Project) -> PublicGalleryAppearance:
    return PublicGalleryAppearance(
        cover_focal_x=float(getattr(source, "cover_focal_x", 50.0)),
        cover_focal_y=float(getattr(source, "cover_focal_y", 50.0)),
        cover_display_option=getattr(source, "cover_display_option", "centered_title"),
        photo_spacing=getattr(source, "public_photo_spacing", "medium"),
        color_scheme=getattr(source, "public_color_scheme", "light"),
        title_font=getattr(source, "title_font", "pt_sans"),
        title_position=getattr(source, "title_position", "auto"),
    )


async def _build_public_gallery_response(
    *,
    share_id: UUID,
    request: Request,
    response: Response,
    repo: ShareLinkRepository,
    s3_client: AsyncS3Client,
    sharelink: ShareLink,
    gallery: Gallery,
    limit: int | None,
    offset: int,
    parent_share_id: UUID | None = None,
    record_view: bool = True,
    project_navigation: PublicProjectResponse | None = None,
    override_appearance: PublicGalleryAppearance | None = None,
    override_cover: PublicCover | None = None,
) -> PublicGalleryResponse:
    response.headers.update(PUBLIC_CACHE_CONTROL_HEADERS)

    media = await appearance_preview.gallery_media(gallery, repo, s3_client, limit=limit, offset=offset, override_cover=override_cover)
    owner = getattr(gallery, "owner", None) or getattr(getattr(sharelink, "project", None), "owner", None)
    photographer = getattr(owner, "display_name", None) or ""
    gallery_name = getattr(gallery, "name", "")
    project_name = getattr(getattr(sharelink, "project", None), "name", None)
    date_str = appearance_preview._date_str(
        getattr(gallery, "shooting_date", None),
        getattr(gallery, "created_at", None),
        getattr(sharelink, "created_at", None),
    )

    if record_view and offset == 0:
        client_ip = _resolved_client_ip(request)
        await repo.record_view(
            share_id,
            ip_address=client_ip,
            user_agent=request.headers.get("user-agent"),
        )

    return PublicGalleryResponse(
        photos=media.photos,
        cover=media.cover,
        photographer=photographer,
        gallery_name=gallery_name,
        date=date_str,
        site_url=_site_url(request),
        total_photos=media.stats.photo_count,
        total_size_bytes=media.stats.total_size_bytes,
        project_id=str(gallery.project_id) if getattr(gallery, "project_id", None) else None,
        project_name=project_name,
        parent_share_id=str(parent_share_id) if parent_share_id else None,
        project_navigation=project_navigation,
        appearance=override_appearance if override_appearance is not None else _public_appearance(gallery),
    )


async def _build_public_project_response(
    *,
    share_id: UUID,
    request: Request,
    response: Response,
    project_repo: ProjectRepository,
    gallery_repo: GalleryRepository,
    s3_client: AsyncS3Client,
    sharelink: ShareLink,
    redis: RedisService | None = None,
    record_view: bool = True,
) -> PublicProjectResponse:
    response.headers.update(PUBLIC_CACHE_CONTROL_HEADERS)

    project = sharelink.project
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)

    await record_project_presence(
        redis,
        project.id,
        ip_address=_resolved_client_ip(request),
        user_agent=request.headers.get("user-agent"),
    )

    galleries = await project_repo.get_visible_project_folders(project.id)

    gallery_ids = [gallery.id for gallery in galleries]
    cover_photo_ids = [gallery.cover_photo_id for gallery in galleries if gallery.cover_photo_id]
    photo_count_by_gallery, total_size_by_gallery, _, cover_thumbnail_by_photo_id, recent_thumbnail_keys_by_gallery = await gallery_repo.get_gallery_list_enrichment(
        gallery_ids,
        cover_photo_ids,
        recent_limit=1,
        status=PhotoUploadStatus.SUCCESSFUL,
    )

    thumbnail_keys: list[str] = list(cover_thumbnail_by_photo_id.values())
    thumbnail_keys.extend(recent_keys[0] for recent_keys in recent_thumbnail_keys_by_gallery.values() if recent_keys)
    thumbnail_url_map = await s3_client.generate_presigned_urls_batch(list(dict.fromkeys(thumbnail_keys)), expires_in=7200) if thumbnail_keys else {}

    project_cover, _ = await appearance_preview.project_covers(project, galleries, project_repo, gallery_repo, s3_client)
    gallery_items: list[PublicProjectGallery] = []
    total_listed_photos = 0
    total_size_bytes = 0
    for gallery in galleries:
        photo_count = photo_count_by_gallery.get(gallery.id, 0)
        total_listed_photos += photo_count
        total_size_bytes += total_size_by_gallery.get(gallery.id, 0)
        cover_thumbnail_key = cover_thumbnail_by_photo_id.get(gallery.cover_photo_id) if gallery.cover_photo_id else None
        cover_thumbnail_url = thumbnail_url_map.get(cover_thumbnail_key) if cover_thumbnail_key else None
        if cover_thumbnail_url is None:
            recent_keys = recent_thumbnail_keys_by_gallery.get(gallery.id, [])
            if recent_keys:
                cover_thumbnail_url = thumbnail_url_map.get(recent_keys[0])
        gallery_items.append(
            PublicProjectGallery(
                gallery_id=str(gallery.id),
                gallery_name=gallery.name,
                photo_count=photo_count,
                cover_thumbnail_url=cover_thumbnail_url,
                route_path=f"/share/{share_id}/galleries/{gallery.id}",
                direct_share_path=None,
            )
        )

    if record_view:
        await _record_project_view(ShareLinkRepository(project_repo.db), redis, share_id, request)

    owner = getattr(project, "owner", None)
    photographer = getattr(owner, "display_name", None) or ""
    return PublicProjectResponse(
        project_id=str(project.id),
        project_name=project.name,
        photographer=photographer,
        date=appearance_preview._date_str(getattr(project, "shooting_date", None), getattr(project, "created_at", None), getattr(sharelink, "created_at", None)),
        site_url=_site_url(request),
        cover=project_cover,
        total_listed_galleries=len(gallery_items),
        total_listed_photos=total_listed_photos,
        total_size_bytes=total_size_bytes,
        galleries=gallery_items,
        appearance=_public_appearance(project),
    )


def _ensure_gallery_share_scope(sharelink: ShareLink) -> None:
    if sharelink.scope_type != ShareScopeType.GALLERY.value:
        raise HTTPException(status_code=404, detail="Gallery share not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)


def _require_gallery_share_id(sharelink: ShareLink) -> UUID:
    _ensure_gallery_share_scope(sharelink)
    if sharelink.gallery_id is None:
        raise HTTPException(status_code=404, detail="Gallery not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
    return sharelink.gallery_id


async def _get_downloadable_public_photo(
    *,
    sharelink: ShareLink,
    photo_id: UUID,
    repo: ShareLinkRepository,
) -> Photo:
    if sharelink.scope_type == ShareScopeType.PROJECT.value:
        if sharelink.project_id is None:
            raise HTTPException(status_code=404, detail="Project not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
        photos = await repo.get_photos_by_ids_and_project(
            sharelink.project_id,
            [photo_id],
            listed_only=True,
            status=PhotoUploadStatus.SUCCESSFUL,
        )
    else:
        gallery_id = _require_gallery_share_id(sharelink)
        photos = await repo.get_photos_by_ids_and_gallery(gallery_id, [photo_id], status=PhotoUploadStatus.SUCCESSFUL)

    if not photos:
        raise HTTPException(status_code=404, detail="Photo not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
    return photos[0]


@router.get("/{share_id}", response_model=PublicShareResponse)
async def get_photos_by_sharelink(
    share_id: UUID,
    request: Request,
    response: Response,
    limit: int | None = Query(None, ge=1, le=500, description="Limit number of photos to return"),
    offset: int = Query(0, ge=0, description="Offset for pagination"),
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    project_repo: ProjectRepository = Depends(get_project_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    redis: RedisService | None = Depends(get_redis),
) -> PublicShareResponse:
    if sharelink.scope_type == ShareScopeType.PROJECT.value:
        return await _build_public_project_response(
            share_id=share_id,
            request=request,
            response=response,
            project_repo=project_repo,
            gallery_repo=gallery_repo,
            s3_client=s3_client,
            sharelink=sharelink,
            redis=redis,
        )

    gallery = sharelink.gallery
    if gallery is None:
        raise HTTPException(status_code=404, detail="Gallery not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
    return await _build_public_gallery_response(
        share_id=share_id,
        request=request,
        response=response,
        repo=repo,
        s3_client=s3_client,
        sharelink=sharelink,
        gallery=gallery,
        limit=limit,
        offset=offset,
    )


@router.get("/{share_id}/galleries/{gallery_id}", response_model=PublicGalleryResponse)
async def get_project_gallery_by_sharelink(
    share_id: UUID,
    gallery_id: UUID,
    request: Request,
    response: Response,
    limit: int | None = Query(None, ge=1, le=500, description="Limit number of photos to return"),
    offset: int = Query(0, ge=0, description="Offset for pagination"),
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    project_repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    redis: RedisService | None = Depends(get_redis),
) -> PublicGalleryResponse:
    if sharelink.scope_type != ShareScopeType.PROJECT.value or sharelink.project is None:
        raise HTTPException(status_code=404, detail="Project share not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)

    gallery = await project_repo.get_visible_project_gallery_by_id(sharelink.project.id, gallery_id)
    if gallery is None:
        logger.warning(
            "Denied hidden or missing gallery access via project share",
            extra={"scope_type": "project", "share_id": str(share_id), "gallery_id": str(gallery_id)},
        )
        raise HTTPException(status_code=404, detail="Gallery not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)

    project_navigation = await _build_public_project_response(
        share_id=share_id,
        request=request,
        response=response,
        project_repo=project_repo,
        gallery_repo=gallery_repo,
        s3_client=s3_client,
        sharelink=sharelink,
        redis=redis,
        record_view=False,
    )

    result = await _build_public_gallery_response(
        share_id=share_id,
        request=request,
        response=response,
        repo=repo,
        s3_client=s3_client,
        sharelink=sharelink,
        gallery=gallery,
        limit=limit,
        offset=offset,
        parent_share_id=share_id,
        record_view=False,
        project_navigation=project_navigation,
        override_appearance=project_navigation.appearance,
        override_cover=project_navigation.cover,
    )
    await _record_project_view(repo, redis, share_id, request)
    return result


@router.get("/{share_id}/photos/by-ids", response_model=list[PublicPhoto])
async def get_public_photos_by_ids(
    share_id: UUID,
    response: Response,
    photo_ids: list[UUID] = Query(..., min_length=1, max_length=PHOTO_ID_BATCH_MAX, description="Ordered list of photo ids to resolve"),
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
) -> list[PublicPhoto]:
    response.headers.update(PUBLIC_CACHE_CONTROL_HEADERS)
    unique_photo_ids = list(dict.fromkeys(photo_ids))
    if sharelink.scope_type == ShareScopeType.PROJECT.value:
        if sharelink.project_id is None:
            raise HTTPException(status_code=404, detail="Project not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
        photos = await repo.get_photos_by_ids_and_project(
            sharelink.project_id,
            unique_photo_ids,
            listed_only=True,
        )
    else:
        gallery_id = _require_gallery_share_id(sharelink)
        photos = await repo.get_photos_by_ids_and_gallery(gallery_id, unique_photo_ids)
    photo_map = {photo.id: photo for photo in photos}
    # Filter to complete media only; a video is public only after its playback derivative exists.
    successful = [photo_map[photo_id] for photo_id in unique_photo_ids if photo_id in photo_map and appearance_preview._is_public_media_ready(photo_map[photo_id])]

    if not successful:
        return []

    thumbnail_keys = [photo.thumbnail_object_key for photo in successful]

    # Build disposition map: for videos use playback key, for images use object key
    full_dispositions: dict[str, str] = {}
    for photo in successful:
        if photo.media_type == MediaType.VIDEO.value and photo.playback_object_key:
            full_key = photo.playback_object_key
        else:
            full_key = get_photo_delivery_key(photo)
        full_dispositions[full_key] = build_content_disposition(photo.display_name, disposition_type="inline")

    thumb_url_map = await s3_client.generate_presigned_urls_batch(thumbnail_keys)
    full_url_map = await s3_client.generate_presigned_urls_batch_for_dispositions(full_dispositions)

    result: list[PublicPhoto] = []
    for photo in successful:
        thumb_url = thumb_url_map.get(photo.thumbnail_object_key, "")

        if photo.media_type == MediaType.VIDEO.value and photo.playback_object_key:
            presigned_url = full_url_map.get(photo.playback_object_key, "")
            playback_url = presigned_url
        else:
            presigned_url = full_url_map.get(get_photo_delivery_key(photo), "")
            playback_url = None

        if presigned_url and thumb_url:
            result.append(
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

    return result


def _public_download_scope(sharelink: ShareLink, *, gallery_id: UUID | None = None) -> DownloadScope:
    if sharelink.scope_type == ShareScopeType.PROJECT.value and sharelink.project_id is not None:
        return DownloadScope(project_id=sharelink.project_id, gallery_id=gallery_id)
    if gallery_id is not None:
        raise HTTPException(status_code=404, detail="Project share not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
    if sharelink.scope_type == ShareScopeType.PROJECT.value:
        raise HTTPException(status_code=404, detail="Project not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
    return DownloadScope(gallery_id=_require_gallery_share_id(sharelink))


@contextlib.contextmanager
def _public_download_errors() -> Iterator[None]:
    try:
        yield
    except HTTPException as exc:
        exc.headers = {**(exc.headers or {}), **PUBLIC_CACHE_CONTROL_HEADERS}
        raise


def _prepare_public_download_entries(photos: list[Photo], *, quality: DownloadQuality) -> list[DownloadEntry]:
    with _public_download_errors():
        return prepare_download_entries(photos, quality=quality, include_videos=True, block_pending_rotations=False)


def _public_zip_identity(client: PublicZipClient, sharelink: ShareLink) -> ZipIdentity:
    target = sharelink.project if sharelink.scope_type == ShareScopeType.PROJECT.value else sharelink.gallery
    if target is None:
        raise HTTPException(404, "ShareLink not found", headers=PUBLIC_CACHE_CONTROL_HEADERS)
    return client.identity(target.owner_id, sharelink.id)


def _build_public_zip_response(entries: list[DownloadEntry], identity: ZipIdentity, admission: ZipPermit, archive_name: str) -> Response:
    return build_zip_response(entries, identity=identity, admission=admission, headers={"Content-Disposition": make_content_disposition_header(archive_name), **PUBLIC_CACHE_CONTROL_HEADERS})


@router.get("/{share_id}/photos/{photo_id}/download/estimate", response_model=DownloadEstimateResponse)
async def estimate_public_photo_download(
    photo_id: UUID,
    response: Response,
    include_videos: bool = True,
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> DownloadEstimateResponse:
    response.headers.update(PUBLIC_CACHE_CONTROL_HEADERS)
    photo = await _get_downloadable_public_photo(sharelink=sharelink, photo_id=photo_id, repo=repo)
    return build_download_estimate([photo], include_videos=include_videos, block_pending_rotations=False)


@router.head("/{share_id}/photos/{photo_id}/download")
async def check_public_photo_download(
    photo_id: UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> Response:
    photo = await _get_downloadable_public_photo(sharelink=sharelink, photo_id=photo_id, repo=repo)
    _prepare_public_download_entries([photo], quality=quality)
    return Response(status_code=204, headers=PUBLIC_CACHE_CONTROL_HEADERS)


@router.get("/{share_id}/photos/{photo_id}/download")
async def download_public_photo(
    share_id: UUID,
    photo_id: UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
) -> RedirectResponse:
    photo = await _get_downloadable_public_photo(sharelink=sharelink, photo_id=photo_id, repo=repo)
    entry = _prepare_public_download_entries([photo], quality=quality)[0]
    download_url = await s3_client.generate_presigned_url_async(
        entry.object_key,
        expires_in=7200,
        response_content_disposition=build_content_disposition(entry.filename, disposition_type="attachment"),
    )
    await repo.record_single_download(share_id)
    logger.log_event("download_single_photo", share_id=str(sharelink.id), extra={"photo_id": str(photo.id)})
    return RedirectResponse(download_url, status_code=303, headers=PUBLIC_CACHE_CONTROL_HEADERS)


@router.get("/{share_id}/galleries/{gallery_id}/download/all/estimate", response_model=DownloadEstimateResponse, dependencies=[Depends(rate_public_zip_estimate)])
async def estimate_public_project_gallery_download(
    gallery_id: UUID,
    response: Response,
    include_videos: bool = True,
    downloads: DownloadRepository = Depends(get_download_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> DownloadEstimateResponse:
    response.headers.update(PUBLIC_CACHE_CONTROL_HEADERS)
    with _public_download_errors():
        return await downloads.estimate(_public_download_scope(sharelink, gallery_id=gallery_id), include_videos=include_videos)


@router.head("/{share_id}/galleries/{gallery_id}/download/all")
async def check_project_gallery_photos_zip(
    gallery_id: UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    include_videos: bool = True,
    zip_wait_id: ZipWaitId = None,
    zip_cancel: ZipCancel = False,
    client: PublicZipClient = Depends(public_zip_preflight_client),
    service: ZipAdmission = Depends(get_zip_admission),
    downloads: DownloadRepository = Depends(get_download_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> Response:
    return await _check_public_zip(service, client, sharelink, downloads, quality, include_videos, zip_wait_id, zip_cancel, gallery_id=gallery_id)


@router.get("/{share_id}/galleries/{gallery_id}/download/all")
async def download_project_gallery_photos_zip(
    share_id: UUID,
    gallery_id: UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    include_videos: bool = True,
    zip_wait_id: ZipWaitId = None,
    client: PublicZipClient = Depends(public_zip_download_client),
    admission: ZipPermit = Depends(zip_request_permit, scope="request"),
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    downloads: DownloadRepository = Depends(get_download_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> Response:
    with _public_download_errors():
        scope = _public_download_scope(sharelink, gallery_id=gallery_id)
        identity = bind_zip_request(_public_zip_identity(client, sharelink), zip_wait_id, scope, quality, include_videos, public_target=(share_id, gallery_id))
        async with prepare_admitted_zip(admission, identity, zip_wait_id, downloads.db):
            archive = await downloads.entries(scope, quality=quality, include_videos=include_videos)
            safe_name = sanitize_zip_entry_name(archive.gallery_name or f"gallery_{gallery_id}", fallback=f"gallery_{gallery_id}")
            suffix = "_publication" if quality == DownloadQuality.PUBLICATION else ""
            await repo.record_zip_download(share_id)
            logger.log_event("download_project_gallery_zip", share_id=str(sharelink.id), extra={"gallery_id": str(gallery_id), "photo_count": len(archive.entries)})
            return _build_public_zip_response(archive.entries, identity, admission, f"{safe_name}{suffix}.zip")


@router.get("/{share_id}/download/all/estimate", response_model=DownloadEstimateResponse, dependencies=[Depends(rate_public_zip_estimate)])
async def estimate_public_download(
    response: Response,
    include_videos: bool = True,
    downloads: DownloadRepository = Depends(get_download_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> DownloadEstimateResponse:
    response.headers.update(PUBLIC_CACHE_CONTROL_HEADERS)
    with _public_download_errors():
        return await downloads.estimate(_public_download_scope(sharelink), include_videos=include_videos)


@router.head("/{share_id}/download/all")
async def check_download_all_photos_zip(
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    include_videos: bool = True,
    zip_wait_id: ZipWaitId = None,
    zip_cancel: ZipCancel = False,
    client: PublicZipClient = Depends(public_zip_preflight_client),
    service: ZipAdmission = Depends(get_zip_admission),
    downloads: DownloadRepository = Depends(get_download_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> Response:
    return await _check_public_zip(service, client, sharelink, downloads, quality, include_videos, zip_wait_id, zip_cancel)


async def _check_public_zip(
    service: ZipAdmission,
    client: PublicZipClient,
    sharelink: ShareLink,
    downloads: DownloadRepository,
    quality: DownloadQuality,
    include_videos: bool,
    wait_id: UUID | None,
    cancel: bool,
    *,
    gallery_id: UUID | None = None,
) -> Response:
    response = Response(status_code=204, headers=PUBLIC_CACHE_CONTROL_HEADERS)
    with _public_download_errors():
        scope = _public_download_scope(sharelink, gallery_id=gallery_id)
        await zip_preflight(
            service,
            bind_zip_request(_public_zip_identity(client, sharelink), wait_id, scope, quality, include_videos, public_target=(sharelink.id, gallery_id)),
            wait_id,
            cancel=cancel,
            response=response,
            validate=partial(downloads.check, scope, quality=quality, include_videos=include_videos),
        )
    return response


@router.get("/{share_id}/download/all")
async def download_all_photos_zip(
    share_id: UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    include_videos: bool = True,
    zip_wait_id: ZipWaitId = None,
    client: PublicZipClient = Depends(public_zip_download_client),
    admission: ZipPermit = Depends(zip_request_permit, scope="request"),
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    downloads: DownloadRepository = Depends(get_download_repository),
    sharelink: ShareLink = Depends(get_valid_sharelink),
) -> Response:
    with _public_download_errors():
        scope = _public_download_scope(sharelink)
        identity = bind_zip_request(_public_zip_identity(client, sharelink), zip_wait_id, scope, quality, include_videos, public_target=(share_id, None))
        async with prepare_admitted_zip(admission, identity, zip_wait_id, downloads.db):
            archive = await downloads.entries(scope, quality=quality, include_videos=include_videos)
            prefix = "project" if sharelink.scope_type == ShareScopeType.PROJECT.value else "gallery"
            suffix = "_publication" if quality == DownloadQuality.PUBLICATION else ""
            await repo.record_zip_download(share_id)
            if prefix == "gallery":
                logger.log_event("download_zip", share_id=str(sharelink.id), extra={"photo_count": len(archive.entries)})
            return _build_public_zip_response(archive.entries, identity, admission, f"{prefix}_{share_id}{suffix}.zip")
