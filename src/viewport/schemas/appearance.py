from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, ConfigDict, StringConstraints

from viewport.schemas.gallery import CoverDisplayOption, PhotoSpacing, PublicColorScheme, TitleFont, TitlePosition
from viewport.schemas.public import MediaCover, PublicPhoto


class AppearanceStyle(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cover_display_option: CoverDisplayOption
    public_photo_spacing: PhotoSpacing
    public_color_scheme: PublicColorScheme
    title_font: TitleFont
    title_position: TitlePosition


class TemplateCreate(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
    style: AppearanceStyle


class TemplateResponse(TemplateCreate):
    id: UUID


class AppearanceApplyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    style: AppearanceStyle
    gallery_ids: list[UUID]


class AppearanceApplyResponse(BaseModel):
    applied_count: int


class PreviewGallery(BaseModel):
    gallery_id: UUID
    gallery_name: str
    photo_count: int


class AppearancePreview(BaseModel):
    title: str
    date: str
    photographer: str
    cover: MediaCover | None = None
    automatic_cover: MediaCover | None = None
    galleries: list[PreviewGallery] = []
    active_gallery_id: UUID | None = None
    photos: list[PublicPhoto] = []
    total_photos: int = 0
