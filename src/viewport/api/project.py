import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status

from viewport.auth_utils import get_current_user
from viewport.dependencies import get_gallery_repository, get_project_repository, get_redis
from viewport.dependencies import get_s3_client as get_async_s3_client
from viewport.models.gallery import PhotoUploadStatus
from viewport.models.gallery import ProjectVisibility as GalleryProjectVisibility
from viewport.models.project import Project
from viewport.models.user import User
from viewport.publication_tasks import PROJECT_PUBLICATION_MAX_PHOTOS, request_gallery_publication
from viewport.repositories.gallery_repository import GalleryRepository, ProjectDeletedError
from viewport.repositories.project_repository import _UNSET, AppearanceApplyConflictError, ProjectRepository
from viewport.s3_service import AsyncS3Client
from viewport.schemas.appearance import AppearanceApplyRequest, AppearanceApplyResponse
from viewport.schemas.download import PublicationRequestResponse
from viewport.schemas.gallery import GalleryCreateRequest, GalleryPhotoResponse
from viewport.schemas.project import (
    ProjectCreateRequest,
    ProjectDetailResponse,
    ProjectGalleryReorderRequest,
    ProjectGallerySummaryResponse,
    ProjectListQueryParams,
    ProjectListResponse,
    ProjectPhotosResponse,
    ProjectReorderRequest,
    ProjectResponse,
    ProjectUpdateRequest,
)
from viewport.services.account_deletion import trigger_gallery_cleanup
from viewport.services.project_presence import get_active_viewer_counts
from viewport.services.redis_service import RedisService

router = APIRouter(prefix="/projects", tags=["projects"])


@router.post("/{project_id}/appearance/apply")
async def apply_project_appearance(
    project_id: uuid.UUID,
    request: AppearanceApplyRequest,
    repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
) -> AppearanceApplyResponse:
    try:
        count = await repo.apply_appearance_to_galleries(project_id, current_user.id, request)
    except AppearanceApplyConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if count is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return AppearanceApplyResponse(applied_count=count)


def _serialize_project_response(
    project: Project,
    *,
    gallery_count: int,
    visible_gallery_count: int,
    entry_gallery_id: uuid.UUID | None,
    entry_gallery_name: str | None,
    total_photo_count: int,
    total_size_bytes: int,
    has_active_share_links: bool,
    cover_photo_thumbnail_url: str | None,
    preview_thumbnail_urls: list[str] | None = None,
    active_share_link_count: int = 0,
    latest_share_link_id: uuid.UUID | None = None,
    active_viewers_count: int = 0,
    last_activity_at: datetime | None = None,
) -> ProjectResponse:
    return ProjectResponse(
        id=str(project.id),
        owner_id=str(project.owner_id),
        name=project.name,
        created_at=project.created_at,
        shooting_date=project.shooting_date,
        manual_order=project.manual_order,
        gallery_count=gallery_count,
        visible_gallery_count=visible_gallery_count,
        entry_gallery_id=str(entry_gallery_id) if entry_gallery_id else None,
        entry_gallery_name=entry_gallery_name,
        has_entry_gallery=entry_gallery_id is not None,
        total_photo_count=total_photo_count,
        total_size_bytes=total_size_bytes,
        has_active_share_links=has_active_share_links,
        active_share_link_count=active_share_link_count,
        latest_share_link_id=str(latest_share_link_id) if latest_share_link_id else None,
        active_viewers_count=active_viewers_count,
        last_activity_at=last_activity_at or project.created_at,
        cover_photo_thumbnail_url=cover_photo_thumbnail_url,
        preview_thumbnail_urls=preview_thumbnail_urls or [],
        cover_photo_id=str(project.cover_photo_id) if project.cover_photo_id else None,
        cover_focal_x=float(project.cover_focal_x),
        cover_focal_y=float(project.cover_focal_y),
        cover_display_option=project.cover_display_option,
        public_photo_spacing=project.public_photo_spacing,
        public_color_scheme=project.public_color_scheme,
        title_font=project.title_font,
        title_position=project.title_position,
    )


def _resolve_project_cover_thumbnail_url(
    galleries: list,
    cover_thumbnail_by_photo_id: dict[uuid.UUID, str],
    recent_keys: list[str],
    thumbnail_url_by_key: dict[str, str],
) -> str | None:
    explicit_cover_key = next(
        (cover_thumbnail_by_photo_id[gallery.cover_photo_id] for gallery in galleries if gallery.cover_photo_id in cover_thumbnail_by_photo_id),
        None,
    )
    fallback_cover_key = recent_keys[0] if recent_keys else None
    if explicit_cover_key:
        return thumbnail_url_by_key.get(explicit_cover_key)
    if fallback_cover_key:
        return thumbnail_url_by_key.get(fallback_cover_key)
    return None


async def _build_project_response(
    project: Project,
    repo: ProjectRepository,
    gallery_repo: GalleryRepository,
    s3_client: AsyncS3Client,
    redis: RedisService | None = None,
) -> ProjectResponse:
    galleries = await repo.get_project_folders_by_owner(project.id, project.owner_id)
    gallery_ids = [gallery.id for gallery in galleries]
    cover_photo_ids = [gallery.cover_photo_id for gallery in galleries if gallery.cover_photo_id]
    (
        photo_count_by_gallery,
        total_size_by_gallery,
        _,
        cover_thumbnail_by_photo_id,
        _,
    ) = await gallery_repo.get_gallery_list_enrichment(
        gallery_ids,
        cover_photo_ids,
        recent_limit=0,
    )

    gallery_count = len(galleries)
    visible_gallery_count = sum(1 for gallery in galleries if getattr(gallery, "project_visibility", "listed") == "listed")
    entry_gallery = galleries[0] if galleries else None
    total_photo_count = sum(photo_count_by_gallery.get(gallery.id, 0) for gallery in galleries)
    total_size_bytes = sum(total_size_by_gallery.get(gallery.id, 0) for gallery in galleries)
    share_summary = (await repo.get_project_share_summaries([project.id])).get(project.id, (0, None, None))
    active_share_link_count, latest_share_link_id, share_activity_at = share_summary
    recent_keys = await repo.get_recent_project_thumbnail_keys(project.id, listed_only=False, limit=4)
    photo_activity_at = (await repo.get_project_last_photo_activity([project.id])).get(project.id)
    active_viewers_count = (await get_active_viewer_counts(redis, [project.id])).get(project.id, 0)

    # Prefer project-level cover photo for dashboard thumbnail
    project_cover_thumbnail_key: str | None = None
    if project.cover_photo_id:
        project_cover_photo = await repo.get_photo_by_id_for_project(project.id, project.cover_photo_id)
        if project_cover_photo and project_cover_photo.thumbnail_object_key and project_cover_photo.status == PhotoUploadStatus.SUCCESSFUL:
            project_cover_thumbnail_key = project_cover_photo.thumbnail_object_key

    all_thumbnail_keys: list[str] = []
    all_thumbnail_keys.extend(cover_thumbnail_by_photo_id.values())
    all_thumbnail_keys.extend(recent_keys)
    if project_cover_thumbnail_key:
        all_thumbnail_keys.append(project_cover_thumbnail_key)
    thumbnail_url_by_key = (
        await s3_client.generate_presigned_urls_batch(
            list(dict.fromkeys(all_thumbnail_keys)),
            expires_in=7200,
        )
        if all_thumbnail_keys
        else {}
    )

    cover_thumbnail_url: str | None = None
    if project_cover_thumbnail_key:
        cover_thumbnail_url = thumbnail_url_by_key.get(project_cover_thumbnail_key)
    if cover_thumbnail_url is None:
        cover_thumbnail_url = _resolve_project_cover_thumbnail_url(
            galleries,
            cover_thumbnail_by_photo_id,
            recent_keys,
            thumbnail_url_by_key,
        )
    preview_thumbnail_urls = [thumbnail_url_by_key[key] for key in recent_keys if key in thumbnail_url_by_key][:4]
    last_activity_at = _latest_datetime(project.created_at, photo_activity_at, share_activity_at)

    return _serialize_project_response(
        project,
        gallery_count=gallery_count,
        visible_gallery_count=visible_gallery_count,
        entry_gallery_id=entry_gallery.id if entry_gallery else None,
        entry_gallery_name=entry_gallery.name if entry_gallery else None,
        total_photo_count=total_photo_count,
        total_size_bytes=total_size_bytes,
        has_active_share_links=active_share_link_count > 0,
        cover_photo_thumbnail_url=cover_thumbnail_url,
        preview_thumbnail_urls=preview_thumbnail_urls,
        active_share_link_count=active_share_link_count,
        latest_share_link_id=latest_share_link_id,
        active_viewers_count=active_viewers_count,
        last_activity_at=last_activity_at,
    )


async def _build_project_responses(
    projects: list[Project],
    repo: ProjectRepository,
    gallery_repo: GalleryRepository,
    s3_client: AsyncS3Client,
    redis: RedisService | None = None,
) -> list[ProjectResponse]:
    if not projects:
        return []

    project_ids = [project.id for project in projects]
    project_galleries = await repo.get_project_folders_for_projects(project_ids)
    share_summaries = await repo.get_project_share_summaries(project_ids)
    photo_activity_by_project = await repo.get_project_last_photo_activity(project_ids)
    active_viewer_counts = await get_active_viewer_counts(redis, project_ids)
    recent_thumbnail_keys_by_project = await repo.get_recent_project_thumbnail_keys_by_project_ids(project_ids, limit=4)

    galleries_by_project: dict[uuid.UUID, list] = {}
    gallery_ids: list[uuid.UUID] = []
    cover_photo_ids: list[uuid.UUID] = []
    for gallery in project_galleries:
        if gallery.project_id is None:
            continue
        galleries_by_project.setdefault(gallery.project_id, []).append(gallery)
        gallery_ids.append(gallery.id)
        if gallery.cover_photo_id:
            cover_photo_ids.append(gallery.cover_photo_id)

    project_cover_photo_ids = [p.cover_photo_id for p in projects if p.cover_photo_id is not None]
    cover_photo_ids.extend(project_cover_photo_ids)

    (
        photo_count_by_gallery,
        total_size_by_gallery,
        _,
        cover_thumbnail_by_photo_id,
        _,
    ) = await gallery_repo.get_gallery_list_enrichment(
        gallery_ids,
        cover_photo_ids,
        recent_limit=0,
    )

    all_thumbnail_keys: list[str] = []
    all_thumbnail_keys.extend(cover_thumbnail_by_photo_id.values())
    all_thumbnail_keys.extend(key for recent_keys in recent_thumbnail_keys_by_project.values() for key in recent_keys)
    thumbnail_url_by_key = (
        await s3_client.generate_presigned_urls_batch(
            list(dict.fromkeys(all_thumbnail_keys)),
            expires_in=7200,
        )
        if all_thumbnail_keys
        else {}
    )

    responses: list[ProjectResponse] = []
    for project in projects:
        galleries = galleries_by_project.get(project.id, [])
        gallery_count = len(galleries)
        listed_galleries = [gallery for gallery in galleries if getattr(gallery, "project_visibility", "listed") == "listed"]
        total_photo_count = sum(photo_count_by_gallery.get(gallery.id, 0) for gallery in galleries)
        total_size_bytes = sum(total_size_by_gallery.get(gallery.id, 0) for gallery in galleries)
        entry_gallery = galleries[0] if galleries else None
        recent_keys = recent_thumbnail_keys_by_project.get(project.id, [])

        # Prefer project-level cover thumbnail, fall back to gallery-derived
        project_cid = project.cover_photo_id
        project_cover_key = cover_thumbnail_by_photo_id.get(project_cid) if project_cid else None
        cover_thumbnail_url: str | None = None
        if project_cover_key:
            cover_thumbnail_url = thumbnail_url_by_key.get(project_cover_key)
        if cover_thumbnail_url is None:
            cover_thumbnail_url = _resolve_project_cover_thumbnail_url(
                galleries,
                cover_thumbnail_by_photo_id,
                recent_keys,
                thumbnail_url_by_key,
            )
        preview_thumbnail_urls = [thumbnail_url_by_key[key] for key in recent_keys if key in thumbnail_url_by_key][:4]
        active_share_link_count, latest_share_link_id, share_activity_at = share_summaries.get(
            project.id,
            (0, None, None),
        )
        last_activity_at = _latest_datetime(
            project.created_at,
            photo_activity_by_project.get(project.id),
            share_activity_at,
        )

        responses.append(
            _serialize_project_response(
                project,
                gallery_count=gallery_count,
                visible_gallery_count=len(listed_galleries),
                entry_gallery_id=entry_gallery.id if entry_gallery else None,
                entry_gallery_name=entry_gallery.name if entry_gallery else None,
                total_photo_count=total_photo_count,
                total_size_bytes=total_size_bytes,
                has_active_share_links=active_share_link_count > 0,
                cover_photo_thumbnail_url=cover_thumbnail_url,
                preview_thumbnail_urls=preview_thumbnail_urls,
                active_share_link_count=active_share_link_count,
                latest_share_link_id=latest_share_link_id,
                active_viewers_count=active_viewer_counts.get(project.id, 0),
                last_activity_at=last_activity_at,
            )
        )

    return responses


def _latest_datetime(*values: datetime | None) -> datetime:
    candidates = [value for value in values if value is not None]
    if not candidates:
        return datetime.now(UTC)
    return max(
        candidates,
        key=lambda value: value if value.tzinfo is not None else value.replace(tzinfo=UTC),
    )


async def _build_project_gallery_responses(
    galleries: list,
    gallery_repo: GalleryRepository,
    s3_client: AsyncS3Client,
    *,
    project_name: str,
) -> list[ProjectGallerySummaryResponse]:
    if not galleries:
        return []

    gallery_ids = [gallery.id for gallery in galleries]
    cover_photo_ids = [gallery.cover_photo_id for gallery in galleries if gallery.cover_photo_id]
    (
        photo_count_by_gallery,
        total_size_by_gallery,
        active_share_gallery_ids,
        cover_thumbnail_by_photo_id,
        recent_thumbnail_keys_by_gallery,
    ) = await gallery_repo.get_gallery_list_enrichment(gallery_ids, cover_photo_ids, recent_limit=1)

    all_thumbnail_keys: list[str] = []
    all_thumbnail_keys.extend(cover_thumbnail_by_photo_id.values())
    for keys in recent_thumbnail_keys_by_gallery.values():
        all_thumbnail_keys.extend(keys[:1])

    presigned_by_key = await s3_client.generate_presigned_urls_batch(list(dict.fromkeys(all_thumbnail_keys)), expires_in=7200) if all_thumbnail_keys else {}

    responses: list[ProjectGallerySummaryResponse] = []
    for gallery in galleries:
        cover_key = cover_thumbnail_by_photo_id.get(gallery.cover_photo_id) if gallery.cover_photo_id else None
        recent_keys = recent_thumbnail_keys_by_gallery.get(gallery.id, [])
        fallback_cover_key = recent_keys[0] if recent_keys else None
        cover_thumbnail_url = presigned_by_key.get(cover_key) if cover_key else presigned_by_key.get(fallback_cover_key) if fallback_cover_key else None
        responses.append(
            ProjectGallerySummaryResponse(
                id=str(gallery.id),
                owner_id=str(gallery.owner_id),
                project_id=str(gallery.project_id) if gallery.project_id else None,
                project_name=project_name,
                project_position=int(getattr(gallery, "project_position", 0) or 0),
                project_visibility=getattr(gallery, "project_visibility", "listed"),
                name=gallery.name,
                created_at=gallery.created_at,
                shooting_date=gallery.shooting_date,
                cover_photo_id=str(gallery.cover_photo_id) if gallery.cover_photo_id else None,
                photo_count=photo_count_by_gallery.get(gallery.id, 0),
                total_size_bytes=total_size_by_gallery.get(gallery.id, 0),
                has_active_share_links=gallery.id in active_share_gallery_ids,
                cover_photo_thumbnail_url=cover_thumbnail_url,
            )
        )
    return responses


@router.post("", response_model=ProjectResponse, status_code=status.HTTP_201_CREATED)
async def create_project(
    request: ProjectCreateRequest,
    repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    redis: RedisService | None = Depends(get_redis),
) -> ProjectResponse:
    project = await repo.create_project(
        current_user.id,
        request.name,
        request.shooting_date,
    )
    return await _build_project_response(project, repo, gallery_repo, s3_client, redis)


@router.get("", response_model=ProjectListResponse)
async def list_projects(
    repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    redis: RedisService | None = Depends(get_redis),
    list_query: ProjectListQueryParams = Depends(),
    page: int = Query(1, ge=1),
    size: int = Query(10, ge=1, le=100),
) -> ProjectListResponse:
    projects, total = await repo.get_projects_by_owner(
        current_user.id,
        page=page,
        size=size,
        search=list_query.search,
        sort_by=list_query.sort_by,
        order=list_query.order,
    )
    responses = await _build_project_responses(projects, repo, gallery_repo, s3_client, redis)
    return ProjectListResponse(projects=responses, total=total, page=page, size=size)


@router.patch("/reorder", status_code=status.HTTP_204_NO_CONTENT)
async def reorder_projects(
    request: ProjectReorderRequest,
    repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
) -> None:
    try:
        ordered_project_ids = [uuid.UUID(project_id) for project_id in request.project_ids]
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Invalid project id") from exc

    try:
        await repo.reorder_projects(current_user.id, ordered_project_ids)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{project_id}", response_model=ProjectDetailResponse)
async def get_project_detail(
    project_id: uuid.UUID,
    repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    redis: RedisService | None = Depends(get_redis),
) -> ProjectDetailResponse:
    project = await repo.get_project_by_id_and_owner(project_id, current_user.id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    base_response = await _build_project_response(project, repo, gallery_repo, s3_client, redis)
    galleries = await repo.get_project_folders_by_owner(project_id, current_user.id)
    gallery_responses = await _build_project_gallery_responses(galleries, gallery_repo, s3_client, project_name=project.name)
    return ProjectDetailResponse(**base_response.model_dump(), galleries=gallery_responses)


@router.patch("/{project_id}", response_model=ProjectResponse)
async def update_project(
    project_id: uuid.UUID,
    request: ProjectUpdateRequest,
    repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    redis: RedisService | None = Depends(get_redis),
) -> ProjectResponse:
    # Parse cover_photo_id (mirror gallery endpoint logic)
    cover_photo_id: object = _UNSET
    if "cover_photo_id" in request.model_fields_set:
        if request.cover_photo_id is None:
            cover_photo_id = None  # explicit clear
        else:
            try:
                parsed = uuid.UUID(str(request.cover_photo_id))
            except ValueError as exc:
                raise HTTPException(status_code=422, detail="Invalid cover_photo_id") from exc
            cover_photo_id = parsed
            photo = await repo.get_photo_by_id_for_project(
                project_id,
                parsed,
                owner_id=current_user.id,
                listed_only=False,
            )
            if not photo:
                raise HTTPException(status_code=404, detail="Project or cover photo not found")

    project = await repo.update_project(
        project_id,
        current_user.id,
        name=request.name,
        shooting_date=request.shooting_date,
        cover_photo_id=cover_photo_id,
        cover_focal_x=request.cover_focal_x,
        cover_focal_y=request.cover_focal_y,
        cover_display_option=request.cover_display_option,
        public_photo_spacing=request.public_photo_spacing,
        public_color_scheme=request.public_color_scheme,
        title_font=request.title_font,
        title_position=request.title_position,
    )
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return await _build_project_response(project, repo, gallery_repo, s3_client, redis)


@router.get("/{project_id}/photos", response_model=ProjectPhotosResponse)
async def get_project_photos(
    project_id: uuid.UUID,
    repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    listed_only: bool = False,
) -> ProjectPhotosResponse:
    project = await repo.get_project_by_id_and_owner(project_id, current_user.id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    photos, total = await repo.get_project_photos(project_id, current_user.id, limit=limit, offset=offset, listed_only=listed_only)

    items = await GalleryPhotoResponse.from_db_photos_batch(photos, s3_client)
    return ProjectPhotosResponse(photos=items, total=total)


@router.post("/{project_id}/publication", response_model=PublicationRequestResponse)
async def request_project_publication_photos(
    project_id: uuid.UUID,
    repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
) -> PublicationRequestResponse:
    project = await repo.get_project_by_id_and_owner(project_id, current_user.id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    photos, prepared_count = await repo.get_project_publication_photos(project_id, current_user.id, limit=PROJECT_PUBLICATION_MAX_PHOTOS + 1)
    return await request_gallery_publication(project_id, photos, already_prepared_count=prepared_count)


@router.delete("/{project_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_project(
    project_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    repo: ProjectRepository = Depends(get_project_repository),
    current_user: User = Depends(get_current_user),
) -> None:
    deleted_gallery_ids = await repo.delete_project(project_id, current_user.id)
    if deleted_gallery_ids is None:
        raise HTTPException(status_code=404, detail="Project not found")
    if deleted_gallery_ids:
        background_tasks.add_task(trigger_gallery_cleanup, deleted_gallery_ids)


@router.put("/{project_id}/galleries/reorder", status_code=status.HTTP_204_NO_CONTENT)
async def reorder_project_galleries(
    project_id: uuid.UUID,
    request: ProjectGalleryReorderRequest,
    project_repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
) -> None:
    project = await project_repo.get_project_by_id_and_owner(project_id, current_user.id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    try:
        ordered_gallery_ids = [uuid.UUID(gallery_id) for gallery_id in request.gallery_ids]
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Invalid gallery id") from exc

    try:
        await gallery_repo.reorder_project_galleries(project_id, current_user.id, ordered_gallery_ids)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ProjectDeletedError as exc:
        raise HTTPException(status_code=404, detail="Project not found") from exc


@router.post("/{project_id}/galleries", response_model=ProjectGallerySummaryResponse, status_code=status.HTTP_201_CREATED)
async def create_project_gallery(
    project_id: uuid.UUID,
    request: GalleryCreateRequest,
    project_repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    current_user: User = Depends(get_current_user),
    s3_client: AsyncS3Client = Depends(get_async_s3_client),
) -> ProjectGallerySummaryResponse:
    project = await project_repo.get_project_by_id_and_owner(project_id, current_user.id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    try:
        gallery = await gallery_repo.create_gallery(
            current_user.id,
            request.name,
            request.shooting_date,
            public_sort_by=request.public_sort_by,
            public_sort_order=request.public_sort_order,
            project_id=project.id,
            project_position=request.project_position,
            project_visibility=GalleryProjectVisibility(request.project_visibility.value),
        )
    except ProjectDeletedError as exc:
        raise HTTPException(status_code=404, detail="Project not found") from exc
    gallery_responses = await _build_project_gallery_responses([gallery], gallery_repo, s3_client, project_name=project.name)
    return gallery_responses[0]
