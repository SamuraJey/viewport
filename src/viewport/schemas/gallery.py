from datetime import date, datetime
from enum import StrEnum
from typing import Self

from pydantic import BaseModel, Field, field_validator, model_validator

from viewport.gallery_constants import GALLERY_NAME_MAX_LENGTH, PHOTO_SEARCH_MAX_LENGTH, PUBLIC_GALLERY_SORT_BY_DEFAULT, PUBLIC_GALLERY_SORT_ORDER_DEFAULT
from viewport.schemas.photo import GalleryPhotoResponse


class GalleryPhotoSortBy(StrEnum):
    UPLOADED_AT = "uploaded_at"
    ORIGINAL_FILENAME = "original_filename"
    FILE_SIZE = "file_size"


class SortOrder(StrEnum):
    ASC = "asc"
    DESC = "desc"


class GalleryListSortBy(StrEnum):
    CREATED_AT = "created_at"
    SHOOTING_DATE = "shooting_date"
    NAME = "name"
    PHOTO_COUNT = "photo_count"
    TOTAL_SIZE_BYTES = "total_size_bytes"


class ProjectVisibility(StrEnum):
    LISTED = "listed"
    DIRECT_ONLY = "direct_only"


class CoverDisplayOption(StrEnum):
    CENTERED_TITLE = "centered_title"
    TEXT_BLOCK = "text_block"
    MINIMALIST = "minimalist"


class TitleFont(StrEnum):
    PT_SANS = "pt_sans"
    PT_SERIF = "pt_serif"
    OSWALD = "oswald"


class TitlePosition(StrEnum):
    AUTO = "auto"
    TOP_LEFT = "top_left"
    TOP_CENTER = "top_center"
    TOP_RIGHT = "top_right"
    MIDDLE_LEFT = "middle_left"
    MIDDLE_CENTER = "middle_center"
    MIDDLE_RIGHT = "middle_right"
    BOTTOM_LEFT = "bottom_left"
    BOTTOM_CENTER = "bottom_center"
    BOTTOM_RIGHT = "bottom_right"


class PhotoSpacing(StrEnum):
    SMALL = "small"
    MEDIUM = "medium"
    LARGE = "large"


class PublicColorScheme(StrEnum):
    LIGHT = "light"
    DARK = "dark"


class GalleryListQueryParams(BaseModel):
    search: str | None = Field(None, max_length=GALLERY_NAME_MAX_LENGTH, description="Case-insensitive partial gallery name search")
    sort_by: GalleryListSortBy = Field(GalleryListSortBy.CREATED_AT, description="Gallery sorting field")
    order: SortOrder = Field(SortOrder.DESC, description="Sort direction")
    standalone_only: bool = Field(False, description="Return only galleries that are not assigned to a project")
    project_id: str | None = Field(None, description="Optional project filter")

    @field_validator("search")
    @classmethod
    def normalize_search(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        return normalized or None


class GalleryPhotoQueryParams(BaseModel):
    search: str | None = Field(None, max_length=PHOTO_SEARCH_MAX_LENGTH, description="Case-insensitive partial filename search")
    sort_by: GalleryPhotoSortBy | None = Field(None, description="Photo sorting field")
    order: SortOrder | None = Field(None, description="Sort direction")

    @field_validator("search")
    @classmethod
    def normalize_search(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        return normalized or None


class GalleryCreateRequest(BaseModel):
    name: str = Field("", max_length=GALLERY_NAME_MAX_LENGTH, description="Custom name for the gallery")
    shooting_date: date | None = Field(None, description="Displayed shooting date (YYYY-MM-DD)")
    project_id: str | None = Field(None, description="Optional parent project id")
    project_position: int | None = Field(None, ge=0, description="Gallery ordering position inside project")
    project_visibility: ProjectVisibility = Field(ProjectVisibility.LISTED, description="Gallery visibility inside project shares")
    public_sort_by: GalleryPhotoSortBy = Field(
        GalleryPhotoSortBy(PUBLIC_GALLERY_SORT_BY_DEFAULT),
        description="Default sort field for shared/public gallery",
    )
    public_sort_order: SortOrder = Field(
        SortOrder(PUBLIC_GALLERY_SORT_ORDER_DEFAULT),
        description="Default sort direction for shared/public gallery",
    )


class GalleryUpdateRequest(BaseModel):
    name: str | None = Field(None, max_length=GALLERY_NAME_MAX_LENGTH, description="New name for the gallery")
    shooting_date: date | None = Field(None, description="Displayed shooting date (YYYY-MM-DD)")
    project_id: str | None = Field(None, description="Optional parent project id")
    project_position: int | None = Field(None, ge=0, description="Gallery ordering position inside project")
    project_visibility: ProjectVisibility | None = Field(None, description="Gallery visibility inside project shares")
    public_sort_by: GalleryPhotoSortBy | None = Field(None, description="Default sort field for shared/public gallery")
    public_sort_order: SortOrder | None = Field(None, description="Default sort direction for shared/public gallery")
    cover_photo_id: str | None = Field(None, description="Optional cover photo id from this gallery; null clears the explicit cover")
    cover_focal_x: float | None = Field(None, ge=0, le=100, description="Cover focal point x percentage")
    cover_focal_y: float | None = Field(None, ge=0, le=100, description="Cover focal point y percentage")
    cover_display_option: CoverDisplayOption | None = Field(None, description="Public cover composition")
    public_photo_spacing: PhotoSpacing | None = Field(None, description="Spacing between public gallery photos")
    public_color_scheme: PublicColorScheme | None = Field(None, description="Public gallery color scheme")
    title_font: TitleFont | None = Field(None, description="Public cover title font")
    title_position: TitlePosition | None = Field(None, description="Public cover title position")

    @model_validator(mode="after")
    def validate_payload(self) -> Self:
        if not self.model_fields_set:
            raise ValueError("At least one field must be provided for update")
        return self


class GalleryResponse(BaseModel):
    id: str
    owner_id: str
    project_id: str | None = Field(None, description="Optional parent project id")
    project_name: str | None = Field(None, description="Optional parent project name")
    project_position: int = Field(0, description="Ordering position within the project")
    project_visibility: ProjectVisibility = Field(ProjectVisibility.LISTED, description="Visibility inside project shares")
    name: str = Field("", description="Custom name for the gallery")
    created_at: datetime
    shooting_date: date
    public_sort_by: GalleryPhotoSortBy = Field(..., description="Default sort field for shared/public gallery")
    public_sort_order: SortOrder = Field(..., description="Default sort direction for shared/public gallery")
    cover_photo_id: str | None = Field(None, description="Optional cover photo id")
    photo_count: int = Field(0, ge=0, description="Number of photos in the gallery")
    total_size_bytes: int = Field(0, ge=0, description="Total size of photos in bytes")
    has_active_share_links: bool = Field(False, description="Whether gallery has any active share links")
    cover_photo_thumbnail_url: str | None = Field(None, description="Presigned URL for cover photo thumbnail")
    cover_focal_x: float = Field(50.0, ge=0, le=100, description="Cover focal point x percentage")
    cover_focal_y: float = Field(50.0, ge=0, le=100, description="Cover focal point y percentage")
    cover_display_option: CoverDisplayOption = Field(CoverDisplayOption.CENTERED_TITLE, description="Public cover composition")
    public_photo_spacing: PhotoSpacing = Field(PhotoSpacing.MEDIUM, description="Spacing between public gallery photos")
    public_color_scheme: PublicColorScheme = Field(PublicColorScheme.LIGHT, description="Public gallery color scheme")
    title_font: TitleFont = Field(TitleFont.PT_SANS, description="Public cover title font")
    title_position: TitlePosition = Field(TitlePosition.AUTO, description="Public cover title position")


class GalleryDetailResponse(BaseModel):
    pending_rotation_count: int = Field(0, ge=0)
    id: str
    owner_id: str
    project_id: str | None = Field(None, description="Optional parent project id")
    project_name: str | None = Field(None, description="Optional parent project name")
    project_position: int = Field(0, description="Ordering position within the project")
    project_visibility: ProjectVisibility = Field(ProjectVisibility.LISTED, description="Visibility inside project shares")
    name: str = Field("", description="Custom name for the gallery")
    created_at: datetime
    shooting_date: date
    public_sort_by: GalleryPhotoSortBy = Field(..., description="Default sort field for shared/public gallery")
    public_sort_order: SortOrder = Field(..., description="Default sort direction for shared/public gallery")
    cover_photo_id: str | None = Field(None, description="Optional cover photo id")
    photo_count: int = Field(0, ge=0, description="Number of photos in the gallery")
    has_active_share_links: bool = Field(False, description="Whether gallery has any active share links")
    cover_photo_thumbnail_url: str | None = Field(None, description="Presigned URL for cover photo thumbnail")
    cover_focal_x: float = Field(50.0, ge=0, le=100, description="Cover focal point x percentage")
    cover_focal_y: float = Field(50.0, ge=0, le=100, description="Cover focal point y percentage")
    cover_display_option: CoverDisplayOption = Field(CoverDisplayOption.CENTERED_TITLE, description="Public cover composition")
    public_photo_spacing: PhotoSpacing = Field(PhotoSpacing.MEDIUM, description="Spacing between public gallery photos")
    public_color_scheme: PublicColorScheme = Field(PublicColorScheme.LIGHT, description="Public gallery color scheme")
    title_font: TitleFont = Field(TitleFont.PT_SANS, description="Public cover title font")
    title_position: TitlePosition = Field(TitlePosition.AUTO, description="Public cover title position")
    photos: list[GalleryPhotoResponse]
    total_photos: int = Field(..., description="Total number of photos in the gallery")
    total_size_bytes: int = Field(..., description="Total size of photos in bytes")


class GalleryListResponse(BaseModel):
    galleries: list[GalleryResponse]
    total: int
    page: int
    size: int
