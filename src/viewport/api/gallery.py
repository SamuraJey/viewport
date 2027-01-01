import logging
import uuid
from functools import partial
from json import JSONDecodeError

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response, status
from pydantic import ValidationError
from sqlalchemy import select

from viewport.auth_utils import get_current_user, get_selected_zip_estimate_owner, get_zip_estimate_owner_id, get_zip_owner_id
from viewport.dependencies import get_download_repository, get_gallery_repository, get_project_repository, get_zip_admission
from viewport.dependencies import get_s3_client as get_async_s3_client
from viewport.models.gallery import MediaType, PhotoUploadStatus
from viewport.models.gallery import ProjectVisibility as GalleryProjectVisibility
from viewport.models.project import Project
from viewport.models.user import User
from viewport.publication_tasks import request_gallery_publication
from viewport.repositories.downloads import DownloadRepository, DownloadScope
from viewport.repositories.gallery_repository import GalleryRepository, ProjectDeletedError
from viewport.repositories.project_repository import ProjectRepository
from viewport.s3_service import AsyncS3Client
from viewport.schemas.download import DownloadEstimateResponse, DownloadQuality, PublicationRequestResponse
from viewport.schemas.gallery import (
    GalleryCreateRequest,
    GalleryDetailResponse,
    GalleryListQueryParams,
    GalleryListResponse,
    GalleryPhotoQueryParams,
    GalleryPhotoSortBy,
    GalleryResponse,
    GalleryUpdateRequest,
    SortOrder,
)
from viewport.schemas.photo import DownloadSelectedPhotosRequest, GalleryPhotoResponse
from viewport.services.account_deletion import trigger_gallery_cleanup
from viewport.services.zip_admission import ZipAdmission
from viewport.zip_http import ZipCancel, ZipWaitId, bind_zip_request, owner_zip_identity, prepare_admitted_zip, rate_owner_zip_download, zip_preflight, zip_request_permit
from viewport.zip_stream import ZipPermit, build_zip_response

router = APIRouter(prefix="/galleries", tags=["galleries"])
logger = logging.getLogger(__name__)


async def _get_project_name(gallery, project_repo: ProjectRepository) -> str | None:
    if not getattr(gallery, "project_id", None):
        return None
    project = await project_repo.get_project_by_id_and_owner(gallery.project_id, gallery.owner_id)
    return project.name if project else None


async def _build_gallery_response(
    gallery,
    repo: GalleryRepository,
    project_repo: ProjectRepository,
    s3_client: AsyncS3Client,
) -> GalleryResponse:
    photo_count = await repo.get_photo_count_by_gallery(gallery.id)
    total_size_bytes = await repo.get_photo_total_size_by_gallery(gallery.id)
    has_active_share_links = await repo.has_active_share_links(gallery.id)
    project_name = await _get_project_name(gallery, project_repo)

    cover_photo_thumbnail_url: str | None = None
    if gallery.cover_photo_id:
        cover_photo = await repo.get_photo_by_id_and_gallery(gallery.cover_photo_id, gallery.id)
        if cover_photo and cover_photo.thumbnail_object_key and cover_photo.status == PhotoUploadStatus.SUCCESSFUL:
            cover_photo_thumbnail_url = await s3_client.generate_presigned_url(
                cover_photo.thumbnail_object_key,
                expires_in=7200,
            )

    if cover_photo_thumbnail_url is None:
        recent_thumbnail_keys = await repo.get_recent_photo_thumbnail_keys_by_gallery(gallery.id, limit=1)
        if recent_thumbnail_keys:
            recent_url_map = await s3_client.generate_presigned_urls_batch(
                recent_thumbnail_keys,
                expires_in=7200,
            )
            cover_photo_thumbnail_url = recent_url_map.get(recent_thumbnail_keys[0])

    return GalleryResponse(
        id=str(gallery.id),
        owner_id=str(gallery.owner_id),
        project_id=str(gallery.project_id) if gallery.project_id else None,
        project_name=project_name,
        project_position=int(getattr(gallery, "project_position", 0) or 0),
        project_visibility=getattr(gallery, "project_visibility", "listed"),
        name=gallery.name,
        created_at=gallery.created_at,
        shooting_date=gallery.shooting_date,
        public_sort_by=gallery.public_sort_by,
        public_sort_order=gallery.public_sort_order,
        cover_photo_id=str(gallery.cover_photo_id) if gallery.cover_photo_id else None,
        photo_count=photo_count,
        total_size_bytes=total_size_bytes,
        has_active_share_links=has_active_share_links,
        cover_photo_thumbnail_url=cover_photo_thumbnail_url,
        cover_focal_x=float(getattr(gallery, "cover_focal_x", 50.0)),
        cover_focal_y=float(getattr(gallery, "cover_focal_y", 50.0)),
        cover_display_option=getattr(gallery, "cover_display_option", "centered_title"),
        public_photo_spacing=getattr(gallery, "public_photo_spacing", "medium"),
        public_color_scheme=getattr(gallery, "public_color_scheme", "light"),
        title_font=getattr(gallery, "title_font", "pt_sans"),
        title_position=getattr(gallery, "title_position", "auto"),
    )


async def _build_gallery_list_responses(
    galleries: list,
    repo: GalleryRepository,
    project_repo: ProjectRepository,
    s3_client: AsyncS3Client,
) -> list[GalleryResponse]:
    if not galleries:
        return []

    gallery_ids = [gallery.id for gallery in galleries]
    cover_photo_ids = [gallery.cover_photo_id for gallery in galleries if gallery.cover_photo_id]
    project_ids = [gallery.project_id for gallery in galleries if getattr(gallery, "project_id", None)]

    (
        photo_count_by_gallery,
        total_size_by_gallery,
        active_share_gallery_ids,
        cover_thumbnail_by_photo_id,
        recent_thumbnail_keys_by_gallery,
    ) = await repo.get_gallery_list_enrichment(gallery_ids, cover_photo_ids, recent_limit=1)

    project_names: dict[uuid.UUID, str] = {}
    if project_ids:
        stmt = select(Project.id, Project.name).where(Project.id.in_(project_ids), Project.is_deleted.is_(False))
        project_names = {project_id: name for project_id, name in (await repo.db.execute(stmt)).all()}

    all_thumbnail_keys: list[str] = []
    all_thumbnail_keys.extend(cover_thumbnail_by_photo_id.values())
    for keys in recent_thumbnail_keys_by_gallery.values():
        all_thumbnail_keys.extend(keys[:1])

    presigned_by_key = await s3_client.generate_presigned_urls_batch(list(dict.fromkeys(all_thumbnail_keys)), expires_in=7200) if all_thumbnail_keys else {}

    responses: list[GalleryResponse] = []
    for gallery in galleries:
        cover_key = cover_thumbnail_by_photo_id.get(gallery.cover_photo_id) if gallery.cover_photo_id else None
        recent_keys = recent_thumbnail_keys_by_gallery.get(gallery.id, [])
        fallback_cover_key = recent_keys[0] if recent_keys else None
        cover_thumbnail_url = presigned_by_key.get(cover_key) if cover_key else presigned_by_key.get(fallback_cover_key) if fallback_cover_key else None

        responses.append(
            GalleryResponse(
                id=str(gallery.id),
                owner_id=str(gallery.owner_id),
                project_id=str(gallery.project_id) if gallery.project_id else None,
                project_name=project_names.get(gallery.project_id) if gallery.project_id else None,
                project_position=int(getattr(gallery, "project_position", 0) or 0),
                project_visibility=getattr(gallery, "project_visibility", "listed"),
                name=gallery.name,
                created_at=gallery.created_at,
                shooting_date=gallery.shooting_date,
                public_sort_by=gallery.public_sort_by,
                public_sort_order=gallery.public_sort_order,
                cover_photo_id=str(gallery.cover_photo_id) if gallery.cover_photo_id else None,
                photo_count=photo_count_by_gallery.get(gallery.id, 0),
                total_size_bytes=total_size_by_gallery.get(gallery.id, 0),
                has_active_share_links=gallery.id in active_share_gallery_ids,
                cover_photo_thumbnail_url=cover_thumbnail_url,
                cover_focal_x=float(getattr(gallery, "cover_focal_x", 50.0)),
                cover_focal_y=float(getattr(gallery, "cover_focal_y", 50.0)),
                cover_display_option=getattr(gallery, "cover_display_option", "centered_title"),
                public_photo_spacing=getattr(gallery, "public_photo_spacing", "medium"),
                public_color_scheme=getattr(gallery, "public_color_scheme", "light"),
                title_font=getattr(gallery, "title_font", "pt_sans"),
                title_position=getattr(gallery, "title_position", "auto"),
            )
        )

    return responses


@router.post("", response_model=GalleryResponse, status_code=status.HTTP_201_CREATED)
async def create_gallery(
    request: GalleryCreateRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    project_repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
) -> GalleryResponse:
    parsed_project_id: uuid.UUID | None = None
    if request.project_id:
        try:
            parsed_project_id = uuid.UUID(str(request.project_id))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="Invalid project_id") from exc
        project = await project_repo.get_project_by_id_and_owner(parsed_project_id, current_user.id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        try:
            gallery = await repo.create_gallery(
                current_user.id,
                request.name,
                request.shooting_date,
                public_sort_by=request.public_sort_by,
                public_sort_order=request.public_sort_order,
                project_id=parsed_project_id,
                project_position=request.project_position,
                project_visibility=GalleryProjectVisibility(request.project_visibility.value),
            )
        except ProjectDeletedError as exc:
            raise HTTPException(status_code=404, detail="Project not found") from exc
    else:
        _, gallery = await project_repo.create_project_with_initial_gallery(
            current_user.id,
            request.name,
            request.shooting_date,
            initial_gallery_name=request.name,
            public_sort_by=request.public_sort_by,
            public_sort_order=request.public_sort_order,
            project_visibility=GalleryProjectVisibility(request.project_visibility.value),
        )

    return await _build_gallery_response(gallery, repo, project_repo, s3_client)


@router.get("", response_model=GalleryListResponse)
async def list_galleries(
    repo: GalleryRepository = Depends(get_gallery_repository),
    project_repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    list_query: GalleryListQueryParams = Depends(),
    page: int = Query(1, ge=1),
    size: int = Query(10, ge=1, le=100),
) -> GalleryListResponse:
    parsed_project_id: uuid.UUID | None = None
    if list_query.project_id:
        try:
            parsed_project_id = uuid.UUID(str(list_query.project_id))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="Invalid project_id") from exc

    galleries, total = await repo.get_galleries_by_owner(
        current_user.id,
        page,
        size,
        search=list_query.search,
        sort_by=list_query.sort_by,
        order=list_query.order,
        standalone_only=list_query.standalone_only,
        project_id=parsed_project_id,
    )

    enriched_galleries = await _build_gallery_list_responses(galleries, repo, project_repo, s3_client)

    return GalleryListResponse(
        galleries=enriched_galleries,
        total=total,
        page=page,
        size=size,
    )


@router.get("/{gallery_id}", response_model=GalleryDetailResponse)
async def get_gallery_detail(
    gallery_id: uuid.UUID,
    repo: GalleryRepository = Depends(get_gallery_repository),
    project_repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    photo_query: GalleryPhotoQueryParams = Depends(),
    limit: int | None = Query(None, ge=1, le=1000, description="Limit number of photos returned (for pagination)"),
    offset: int = Query(0, ge=0, description="Offset for photo pagination"),
) -> GalleryDetailResponse:
    """Get gallery detail with photos."""
    import time

    start_time = time.monotonic()

    db_start = time.monotonic()
    gallery = await repo.get_gallery_by_id_and_owner(gallery_id, current_user.id)
    db_time = time.monotonic() - db_start

    if not gallery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Gallery not found")

    # Filtered count for current detail query context (e.g., search results).
    filtered_photo_count = await repo.get_photo_count_by_gallery(gallery_id, search=photo_query.search)

    (
        photo_count_by_gallery,
        total_size_by_gallery,
        active_share_gallery_ids,
        cover_thumbnail_by_photo_id,
        recent_thumbnail_keys_by_gallery,
    ) = await repo.get_gallery_list_enrichment(
        [gallery_id],
        [gallery.cover_photo_id] if gallery.cover_photo_id else [],
        recent_limit=1,
    )
    photo_count = photo_count_by_gallery.get(gallery_id, 0)
    total_size_bytes = total_size_by_gallery.get(gallery_id, 0)
    has_active_share_links = gallery_id in active_share_gallery_ids

    cover_key = cover_thumbnail_by_photo_id.get(gallery.cover_photo_id) if gallery.cover_photo_id else None
    recent_keys = recent_thumbnail_keys_by_gallery.get(gallery_id, [])
    fallback_cover_key = recent_keys[0] if recent_keys else None
    thumbnail_keys = [key for key in [cover_key, fallback_cover_key] if key]
    presigned_by_key = await s3_client.generate_presigned_urls_batch(list(dict.fromkeys(thumbnail_keys)), expires_in=7200) if thumbnail_keys else {}
    cover_photo_thumbnail_url = presigned_by_key.get(cover_key) if cover_key else presigned_by_key.get(fallback_cover_key) if fallback_cover_key else None

    # Preserve historical default ordering when clients omit both sort params.
    if photo_query.sort_by is None and photo_query.order is None:
        resolved_sort_by = GalleryPhotoSortBy.ORIGINAL_FILENAME
        resolved_order = SortOrder.ASC
    else:
        resolved_sort_by = photo_query.sort_by or GalleryPhotoSortBy.UPLOADED_AT
        resolved_order = photo_query.order or SortOrder.DESC

    photos_to_process = await repo.get_photos_by_gallery_paginated(
        gallery_id=gallery_id,
        limit=limit,
        offset=offset,
        search=photo_query.search,
        sort_by=resolved_sort_by,
        order=resolved_order,
    )
    logger.info(
        "Gallery %s: DB query took %.3fs, total photos: %s, returning: %s (offset=%s, limit=%s, search=%s, sort_by=%s, order=%s)",
        gallery_id,
        db_time,
        photo_count,
        len(photos_to_process),
        offset,
        limit,
        bool(photo_query.search),
        resolved_sort_by.value,
        resolved_order.value,
    )

    # Generate presigned URLs without blocking the request event loop.
    url_start = time.monotonic()
    photo_responses = await GalleryPhotoResponse.from_db_photos_batch(photos_to_process, s3_client)
    url_time = time.monotonic() - url_start

    # Calculate URLs per second
    urls_generated = len(photos_to_process) * 2
    urls_per_second = urls_generated / url_time if url_time > 0 else 0

    total_time = time.monotonic() - start_time
    logger.info("Gallery %s: URL generation took %.3fs (%s URLs, %.0f URLs/s), total time: %.3fs", gallery_id, url_time, urls_generated, urls_per_second, total_time)
    project_name = await _get_project_name(gallery, project_repo)

    return GalleryDetailResponse(
        pending_rotation_count=await repo.pending_rotation_count(gallery_id),
        id=str(gallery.id),
        owner_id=str(gallery.owner_id),
        project_id=str(gallery.project_id) if gallery.project_id else None,
        project_name=project_name,
        project_position=int(getattr(gallery, "project_position", 0) or 0),
        project_visibility=getattr(gallery, "project_visibility", "listed"),
        name=gallery.name,
        created_at=gallery.created_at,
        shooting_date=gallery.shooting_date,
        public_sort_by=gallery.public_sort_by,
        public_sort_order=gallery.public_sort_order,
        cover_photo_id=str(gallery.cover_photo_id) if gallery.cover_photo_id else None,
        photo_count=photo_count,
        has_active_share_links=has_active_share_links,
        cover_photo_thumbnail_url=cover_photo_thumbnail_url,
        cover_focal_x=float(getattr(gallery, "cover_focal_x", 50.0)),
        cover_focal_y=float(getattr(gallery, "cover_focal_y", 50.0)),
        cover_display_option=getattr(gallery, "cover_display_option", "centered_title"),
        public_photo_spacing=getattr(gallery, "public_photo_spacing", "medium"),
        public_color_scheme=getattr(gallery, "public_color_scheme", "light"),
        title_font=getattr(gallery, "title_font", "pt_sans"),
        title_position=getattr(gallery, "title_position", "auto"),
        photos=photo_responses,
        total_photos=filtered_photo_count,
        total_size_bytes=total_size_bytes,
    )


async def _parse_selected_photos_request(request: Request) -> DownloadSelectedPhotosRequest:
    content_type = (request.headers.get("content-type") or "").lower()

    try:
        if "application/json" in content_type:
            payload = await request.json()
            return DownloadSelectedPhotosRequest.model_validate(payload)

        form = await request.form()
        return DownloadSelectedPhotosRequest.model_validate({"photo_ids": form.getlist("photo_ids")})
    except JSONDecodeError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail="Invalid JSON request body") from exc
    except ValidationError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=exc.errors()) from exc


@router.get("/{gallery_id}/download/all/estimate", response_model=DownloadEstimateResponse)
async def estimate_gallery_download(
    gallery_id: uuid.UUID,
    response: Response,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    zip_wait_id: ZipWaitId = None,
    zip_cancel: ZipCancel = False,
    include_videos: bool = True,
    repo: DownloadRepository = Depends(get_download_repository),
    service: ZipAdmission = Depends(get_zip_admission),
    owner_id: uuid.UUID = Depends(get_zip_estimate_owner_id),
) -> DownloadEstimateResponse | Response:
    scope = DownloadScope(gallery_id=gallery_id, owner_id=owner_id)
    result = await zip_preflight(
        service,
        bind_zip_request(owner_zip_identity(owner_id), zip_wait_id, scope, quality, include_videos),
        zip_wait_id,
        cancel=zip_cancel,
        response=response,
        validate=partial(_estimate_owner_zip, repo, scope, quality, include_videos, validate_quality=zip_wait_id is not None),
    )
    return result if result is not None else Response(status_code=204, headers=response.headers)


@router.post("/{gallery_id}/download/selected/estimate", response_model=DownloadEstimateResponse)
async def estimate_selected_download(
    gallery_id: uuid.UUID,
    response: Response,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    zip_wait_id: ZipWaitId = None,
    zip_cancel: ZipCancel = False,
    include_videos: bool = True,
    selection: tuple[uuid.UUID, DownloadSelectedPhotosRequest] = Depends(get_selected_zip_estimate_owner),
    repo: DownloadRepository = Depends(get_download_repository),
    service: ZipAdmission = Depends(get_zip_admission),
) -> DownloadEstimateResponse | Response:
    owner_id, request = selection
    scope = DownloadScope(gallery_id=gallery_id, owner_id=owner_id, selected_ids=request.photo_ids)
    result = await zip_preflight(
        service,
        bind_zip_request(owner_zip_identity(owner_id), zip_wait_id, scope, quality, include_videos),
        zip_wait_id,
        cancel=zip_cancel,
        response=response,
        validate=partial(_estimate_owner_zip, repo, scope, quality, include_videos, validate_quality=zip_wait_id is not None),
    )
    return result if result is not None else Response(status_code=204, headers=response.headers)


async def _estimate_owner_zip(repo: DownloadRepository, scope: DownloadScope, quality: DownloadQuality, include_videos: bool, *, validate_quality: bool) -> DownloadEstimateResponse:
    estimate = await repo.estimate(scope, include_videos=include_videos)
    if validate_quality:
        if not estimate.image_count and not estimate.video_count:
            raise HTTPException(404, "No photos found")
        if quality == DownloadQuality.PUBLICATION and estimate.publication_pending_count:
            raise HTTPException(409, "Publication files are not ready")
    return estimate


@router.post("/{gallery_id}/download/all")
async def download_gallery_zip(
    gallery_id: uuid.UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    include_videos: bool = True,
    zip_wait_id: ZipWaitId = None,
    admission: ZipPermit = Depends(zip_request_permit, scope="request"),
    repo: DownloadRepository = Depends(get_download_repository),
    owner_id: uuid.UUID = Depends(get_zip_owner_id),
) -> Response:
    scope = DownloadScope(gallery_id=gallery_id, owner_id=owner_id)
    identity = bind_zip_request(owner_zip_identity(owner_id), zip_wait_id, scope, quality, include_videos)
    await rate_owner_zip_download(admission.service, identity, zip_wait_id)
    async with prepare_admitted_zip(admission, identity, zip_wait_id, repo.db):
        archive = await repo.entries(scope, quality=quality, include_videos=include_videos)
    suffix = "_publication" if quality == DownloadQuality.PUBLICATION else ""
    return build_zip_response(
        archive.entries,
        identity=identity,
        admission=admission,
        headers={"Content-Disposition": f'attachment; filename="gallery_{gallery_id}{suffix}.zip"'},
    )


@router.post("/{gallery_id}/download/selected")
async def download_selected_photos_zip(
    gallery_id: uuid.UUID,
    quality: DownloadQuality = DownloadQuality.ORIGINAL,
    include_videos: bool = True,
    zip_wait_id: ZipWaitId = None,
    parsed_request: DownloadSelectedPhotosRequest = Depends(_parse_selected_photos_request),
    admission: ZipPermit = Depends(zip_request_permit, scope="request"),
    repo: DownloadRepository = Depends(get_download_repository),
    owner_id: uuid.UUID = Depends(get_zip_owner_id),
) -> Response:
    scope = DownloadScope(gallery_id=gallery_id, owner_id=owner_id, selected_ids=parsed_request.photo_ids)
    identity = bind_zip_request(owner_zip_identity(owner_id), zip_wait_id, scope, quality, include_videos)
    await rate_owner_zip_download(admission.service, identity, zip_wait_id)
    async with prepare_admitted_zip(admission, identity, zip_wait_id, repo.db):
        archive = await repo.entries(scope, quality=quality, include_videos=include_videos)
    suffix = "_publication" if quality == DownloadQuality.PUBLICATION else ""
    return build_zip_response(
        archive.entries,
        identity=identity,
        admission=admission,
        headers={"Content-Disposition": f'attachment; filename="gallery_{gallery_id}_selected{suffix}.zip"'},
    )


@router.post("/{gallery_id}/publication", response_model=PublicationRequestResponse)
async def request_gallery_publication_photos(
    gallery_id: uuid.UUID,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
) -> PublicationRequestResponse:
    if not await repo.get_gallery_by_id_and_owner(gallery_id, current_user.id):
        raise HTTPException(status_code=404, detail="Gallery not found")
    photos = await repo.get_photos_by_gallery_id(gallery_id)
    return await request_gallery_publication(gallery_id, photos)


@router.post("/{gallery_id}/cover/{photo_id}", response_model=GalleryResponse)
async def set_cover_photo(
    gallery_id: uuid.UUID,
    photo_id: uuid.UUID,
    repo: GalleryRepository = Depends(get_gallery_repository),
    project_repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
) -> GalleryResponse:
    logger.info("Setting cover photo for gallery %s, photo %s, user %s", gallery_id, photo_id, current_user.id)

    gallery = await repo.set_cover_photo(gallery_id, photo_id, current_user.id)
    if not gallery:
        logger.warning("Gallery %s or photo %s not found", gallery_id, photo_id)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Gallery or photo not found")

    logger.info("Cover photo set successfully: gallery %s, cover_photo_id=%s", gallery_id, gallery.cover_photo_id)

    return await _build_gallery_response(gallery, repo, project_repo, s3_client)


@router.delete("/{gallery_id}/cover", status_code=status.HTTP_204_NO_CONTENT)
async def clear_cover_photo(
    gallery_id: uuid.UUID,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
) -> None:
    gallery = await repo.clear_cover_photo(gallery_id, current_user.id)
    if not gallery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Gallery not found")


@router.delete("/{gallery_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_gallery(
    gallery_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
) -> None:
    if not await repo.soft_delete_gallery(gallery_id, current_user.id):
        raise HTTPException(status_code=404, detail="Gallery not found")

    background_tasks.add_task(trigger_gallery_cleanup, [gallery_id])


@router.patch("/{gallery_id}", response_model=GalleryResponse)
async def update_gallery(
    gallery_id: uuid.UUID,
    request: GalleryUpdateRequest,
    repo: GalleryRepository = Depends(get_gallery_repository),
    project_repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
) -> GalleryResponse:
    parsed_project_id: uuid.UUID | None = None
    detach_to_new_project = "project_id" in request.model_fields_set and request.project_id is None
    if detach_to_new_project:
        current_gallery = await repo.get_gallery_by_id_and_owner(gallery_id, current_user.id)
        if not current_gallery:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Gallery not found")

        compatibility_result = await project_repo.create_compatibility_project_for_gallery(
            gallery_id,
            current_user.id,
            project_name=request.name if request.name is not None else current_gallery.name,
            shooting_date=request.shooting_date,
            gallery_name=request.name,
            project_visibility=request.project_visibility,
            public_sort_by=request.public_sort_by,
            public_sort_order=request.public_sort_order,
            title_font=request.title_font,
            title_position=request.title_position,
        )
        if not compatibility_result:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Gallery not found")
        _, detached_gallery = compatibility_result
        return await _build_gallery_response(detached_gallery, repo, project_repo, s3_client)
    if "project_id" in request.model_fields_set and request.project_id is not None:
        try:
            parsed_project_id = uuid.UUID(str(request.project_id))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="Invalid project_id") from exc
        project = await project_repo.get_project_by_id_and_owner(parsed_project_id, current_user.id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

    parsed_cover_photo_id: uuid.UUID | None = None
    if "cover_photo_id" in request.model_fields_set:
        if request.cover_photo_id is None:
            parsed_cover_photo_id = None
        else:
            try:
                parsed_cover_photo_id = uuid.UUID(str(request.cover_photo_id))
            except ValueError as exc:
                raise HTTPException(status_code=422, detail="Invalid cover_photo_id") from exc
            photo = await repo.get_photo_by_id_and_gallery(parsed_cover_photo_id, gallery_id)
            if not photo:
                raise HTTPException(status_code=404, detail="Gallery or cover photo not found")
            if photo.status != PhotoUploadStatus.SUCCESSFUL or not photo.thumbnail_object_key or (photo.media_type == MediaType.VIDEO.value and not photo.playback_object_key):
                raise HTTPException(
                    status_code=400,
                    detail="Cover photo must be a successfully processed media item",
                )

    try:
        gallery = await repo.update_gallery(
            gallery_id,
            current_user.id,
            name=request.name,
            shooting_date=request.shooting_date,
            project_id=parsed_project_id,
            project_position=request.project_position,
            project_visibility=request.project_visibility,
            public_sort_by=request.public_sort_by,
            public_sort_order=request.public_sort_order,
            cover_photo_id=parsed_cover_photo_id,
            cover_focal_x=request.cover_focal_x,
            cover_focal_y=request.cover_focal_y,
            cover_display_option=request.cover_display_option,
            public_photo_spacing=request.public_photo_spacing,
            public_color_scheme=request.public_color_scheme,
            title_font=request.title_font,
            title_position=request.title_position,
            fields_set=set(request.model_fields_set),
        )
    except ProjectDeletedError as exc:
        raise HTTPException(status_code=404, detail="Project not found") from exc
    if not gallery:
        if parsed_cover_photo_id is not None:
            raise HTTPException(
                status_code=400,
                detail="Cover photo must be a successfully processed media item",
            )
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Gallery not found")

    return await _build_gallery_response(gallery, repo, project_repo, s3_client)
