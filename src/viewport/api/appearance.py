from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from viewport.auth_utils import get_current_user
from viewport.dependencies import get_appearance_repository, get_gallery_repository, get_project_repository, get_s3_client, get_sharelink_repository
from viewport.models.appearance_template import AppearanceTemplate
from viewport.models.gallery import PhotoUploadStatus
from viewport.models.user import User
from viewport.repositories.appearance_repository import AppearanceRepository
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.project_repository import ProjectRepository
from viewport.repositories.sharelink_repository import ShareLinkRepository
from viewport.s3_service import AsyncS3Client
from viewport.schemas.appearance import AppearancePreview, AppearanceStyle, PreviewGallery, TemplateCreate, TemplateResponse
from viewport.services.appearance_preview import _date_str, gallery_media, project_covers

router = APIRouter(tags=["appearance"])


@router.get("/galleries/{gallery_id}/appearance-preview")
async def gallery_preview(
    gallery_id: UUID,
    response: Response,
    offset: int = Query(0, ge=0),
    current_user: User = Depends(get_current_user),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> AppearancePreview:
    response.headers["Cache-Control"] = "private, no-store"
    gallery = await gallery_repo.get_gallery_by_id_and_owner(gallery_id, current_user.id)
    if not gallery:
        raise HTTPException(404, "Gallery not found")
    media = await gallery_media(gallery, repo, s3_client, limit=100, offset=offset, include_automatic=True)
    return AppearancePreview(
        title=gallery.name,
        date=_date_str(gallery.shooting_date, gallery.created_at),
        photographer=current_user.display_name or "",
        photos=media.photos,
        total_photos=media.stats.photo_count,
        cover=media.cover,
        automatic_cover=media.automatic_cover,
    )


@router.get("/projects/{project_id}/appearance-preview")
async def project_preview(
    project_id: UUID,
    response: Response,
    gallery_id: UUID | None = None,
    offset: int = Query(0, ge=0),
    current_user: User = Depends(get_current_user),
    project_repo: ProjectRepository = Depends(get_project_repository),
    gallery_repo: GalleryRepository = Depends(get_gallery_repository),
    repo: ShareLinkRepository = Depends(get_sharelink_repository),
    s3_client: AsyncS3Client = Depends(get_s3_client),
) -> AppearancePreview:
    response.headers["Cache-Control"] = "private, no-store"
    project = await project_repo.get_project_by_id_and_owner(project_id, current_user.id)
    if not project:
        raise HTTPException(404, "Project not found")
    preview = AppearancePreview(title=project.name, date=_date_str(project.shooting_date, project.created_at), photographer=current_user.display_name or "")
    galleries = await project_repo.get_visible_project_folders(project.id)
    active = next((g for g in galleries if gallery_id is None or g.id == gallery_id), None)
    if active is None:
        if gallery_id is not None:
            raise HTTPException(404, "Gallery not found")
        return preview

    counts, *_ = await gallery_repo.get_gallery_list_enrichment([g.id for g in galleries], [], recent_limit=0, status=PhotoUploadStatus.SUCCESSFUL)
    preview.galleries = [PreviewGallery(gallery_id=g.id, gallery_name=g.name, photo_count=counts.get(g.id, 0)) for g in galleries]
    preview.active_gallery_id = active.id
    cover, automatic = await project_covers(project, galleries, project_repo, gallery_repo, s3_client, include_automatic=True)
    # When the entry gallery is empty, the public tab uses its own effective cover.
    media = await gallery_media(active, repo, s3_client, limit=100, offset=offset, override_cover=automatic)
    preview.cover = cover or media.cover
    preview.automatic_cover = automatic or media.cover
    preview.photos = media.photos
    preview.total_photos = media.stats.photo_count
    return preview


def _template(row: AppearanceTemplate) -> TemplateResponse:
    return TemplateResponse(id=row.id, name=row.name, style=AppearanceStyle.model_validate(row, from_attributes=True))


@router.get("/appearance-templates")
async def list_templates(
    repo: AppearanceRepository = Depends(get_appearance_repository),
    current_user: User = Depends(get_current_user),
) -> list[TemplateResponse]:
    return [_template(row) for row in await repo.list_templates(current_user.id)]


@router.post("/appearance-templates", status_code=201)
async def create_template(
    data: TemplateCreate,
    repo: AppearanceRepository = Depends(get_appearance_repository),
    current_user: User = Depends(get_current_user),
) -> TemplateResponse:
    row = await repo.create_template(current_user.id, data)
    if row is None:
        raise HTTPException(409, "Template name already exists")
    return _template(row)


@router.delete("/appearance-templates/{template_id}", status_code=204)
async def delete_template(
    template_id: UUID,
    repo: AppearanceRepository = Depends(get_appearance_repository),
    current_user: User = Depends(get_current_user),
) -> None:
    if not await repo.delete_template(current_user.id, template_id):
        raise HTTPException(404, "Template not found")
