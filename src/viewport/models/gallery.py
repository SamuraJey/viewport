import uuid
from datetime import UTC, date, datetime
from enum import IntEnum, StrEnum
from typing import TYPE_CHECKING

from sqlalchemy import BigInteger, Boolean, CheckConstraint, Date, DateTime, Float, ForeignKey, Index, Integer, SmallInteger, String, Text, event, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from viewport.gallery_constants import GALLERY_NAME_MAX_LENGTH, PUBLIC_GALLERY_SORT_BY_DEFAULT, PUBLIC_GALLERY_SORT_ORDER_DEFAULT
from viewport.models.appearance_template import AppearanceColumns, appearance_checks
from viewport.models.db import Base

if TYPE_CHECKING:
    from viewport.models.project import Project
    from viewport.models.sharelink import ShareLink


class PhotoUploadStatus(IntEnum):
    """Status of photo upload process (integer mapping)"""

    PENDING = 1  # Presigned URL issued, awaiting upload
    SUCCESSFUL = 2  # File successfully uploaded to S3
    FAILED = 3  # Upload failed
    PROCESSING = 4  # Upload confirmed, media processing in progress
    THUMBNAIL_CREATING = 4  # Backward-compatible alias for PROCESSING


class MediaType(StrEnum):
    IMAGE = "image"
    VIDEO = "video"


class ProjectVisibility(StrEnum):
    LISTED = "listed"
    DIRECT_ONLY = "direct_only"


class Gallery(AppearanceColumns, Base):
    __tablename__ = "galleries"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, unique=True, nullable=False)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("projects.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    name: Mapped[str] = mapped_column(String(GALLERY_NAME_MAX_LENGTH), nullable=False, default="")  # Custom name for the gallery
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(UTC), nullable=False)
    is_deleted: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")
    project_position: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    project_visibility: Mapped[str] = mapped_column(
        String(16),
        nullable=False,
        default=ProjectVisibility.LISTED.value,
        server_default=ProjectVisibility.LISTED.value,
    )
    # Displayed shooting date (defaults to gallery creation date)
    shooting_date: Mapped[date] = mapped_column(Date, nullable=False, default=lambda: datetime.now(UTC).date())
    # Controls default sorting for shared/public gallery views.
    public_sort_by: Mapped[str] = mapped_column(
        String(32),
        nullable=False,
        default=PUBLIC_GALLERY_SORT_BY_DEFAULT,
        server_default=PUBLIC_GALLERY_SORT_BY_DEFAULT,
    )
    public_sort_order: Mapped[str] = mapped_column(
        String(8),
        nullable=False,
        default=PUBLIC_GALLERY_SORT_ORDER_DEFAULT,
        server_default=PUBLIC_GALLERY_SORT_ORDER_DEFAULT,
    )
    private_notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    public_description: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Optional cover photo for public display
    cover_photo_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("photos.id", name="galleries_cover_photo_id_fkey", ondelete="SET NULL", use_alter=True),
        nullable=True,
    )
    # Public gallery appearance settings
    cover_focal_x: Mapped[float] = mapped_column(Float, nullable=False, default=50.0, server_default="50")
    cover_focal_y: Mapped[float] = mapped_column(Float, nullable=False, default=50.0, server_default="50")

    owner = relationship("User", back_populates="galleries")
    project: Mapped["Project | None"] = relationship("Project", back_populates="galleries")
    # Disambiguate relationship via Photo.gallery_id
    photos = relationship(
        "Photo",
        back_populates="gallery",
        passive_deletes=True,
        foreign_keys="Photo.gallery_id",
        order_by="Photo.display_name",
    )
    # Optional relationship to the cover photo (may be None)
    cover_photo: Mapped["Photo | None"] = relationship(
        "Photo",
        primaryjoin="Gallery.cover_photo_id==Photo.id",
        foreign_keys="Gallery.cover_photo_id",
        uselist=False,
        viewonly=True,
    )
    share_links: Mapped[list["ShareLink"]] = relationship("ShareLink", back_populates="gallery", passive_deletes=True)
    __table_args__ = (
        CheckConstraint(
            "project_visibility IN ('listed', 'direct_only')",
            name="ck_galleries_project_visibility",
        ),
        CheckConstraint("cover_focal_x >= 0 AND cover_focal_x <= 100", name="ck_galleries_cover_focal_x_range"),
        CheckConstraint("cover_focal_y >= 0 AND cover_focal_y <= 100", name="ck_galleries_cover_focal_y_range"),
        *appearance_checks(__tablename__),
    )


class Photo(Base):
    __tablename__ = "photos"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    gallery_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("galleries.id", name="photos_gallery_id_fkey", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    # Upload / processing status
    status: Mapped[PhotoUploadStatus] = mapped_column(
        SmallInteger,
        nullable=False,
        default=PhotoUploadStatus.PENDING,
        server_default=str(PhotoUploadStatus.PENDING.value),
    )
    # S3 object key (e.g., gallery_id/filename)
    object_key: Mapped[str] = mapped_column(String, nullable=False)
    # Original filename of the uploaded photo
    display_name: Mapped[str] = mapped_column(String, nullable=False)
    thumbnail_object_key: Mapped[str] = mapped_column(String, nullable=False)
    file_size: Mapped[int] = mapped_column(Integer, nullable=False)
    publication_object_key: Mapped[str | None] = mapped_column(String, nullable=True)
    publication_file_size: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Optional stored dimensions (filled from S3 metadata during upload)
    width: Mapped[int | None] = mapped_column(Integer, nullable=True)
    height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    uploaded_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(UTC), nullable=False)
    upload_expires_at: Mapped[datetime | None] = mapped_column(DateTime)
    upload_dispatch_at: Mapped[datetime | None] = mapped_column(DateTime)
    # Media type discriminator: 'image' or 'video'
    media_type: Mapped[str] = mapped_column(String(16), nullable=False, default=MediaType.IMAGE.value, server_default=MediaType.IMAGE.value)
    # MIME type supplied by the client at presigned-URL request time
    source_content_type: Mapped[str | None] = mapped_column(String(128), nullable=True)
    # S3 key for the transcoded playback asset (video), null for images
    playback_object_key: Mapped[str | None] = mapped_column(String, nullable=True)
    # Video duration in milliseconds, null for images
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Last processing error (null when last processing attempt succeeded)
    processing_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Initial uploads have no attempt ID. Each admin retry supersedes earlier work.
    processing_attempt: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    retry_dispatch_at: Mapped[datetime | None] = mapped_column(DateTime)

    # S3 multipart upload ID when status is PENDING (video uploads)
    multipart_upload_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    multipart_operation: Mapped[str | None] = mapped_column(String(12))
    multipart_operation_token: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    multipart_operation_until: Mapped[datetime | None] = mapped_column(DateTime)
    multipart_accepted_id: Mapped[str | None] = mapped_column(String(255))

    # Non-destructive orientation edits. object_key always remains the upload.
    rotation: Mapped[int] = mapped_column(SmallInteger, nullable=False, default=0, server_default="0")
    requested_rotation: Mapped[int] = mapped_column(SmallInteger, nullable=False, default=0, server_default="0")
    rotation_revision: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    rotated_object_key: Mapped[str | None] = mapped_column(String, nullable=True)
    rotation_status: Mapped[str] = mapped_column(String(16), nullable=False, default="ready", server_default="ready")
    rotation_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    rotation_updated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    # Disambiguate relationship via this model's gallery_id
    gallery: Mapped["Gallery"] = relationship("Gallery", back_populates="photos", foreign_keys=[gallery_id])

    __table_args__ = (
        CheckConstraint("media_type IN ('image', 'video')", name="ck_photos_media_type"),
        CheckConstraint("publication_file_size IS NULL OR publication_file_size > 0", name="ck_photos_publication_size_positive"),
        CheckConstraint("(publication_object_key IS NULL) = (publication_file_size IS NULL)", name="ck_photos_publication_asset_pair"),
        CheckConstraint("rotation IN (0, 90, 180, 270)", name="ck_photos_rotation"),
        CheckConstraint("requested_rotation IN (0, 90, 180, 270)", name="ck_photos_requested_rotation"),
        CheckConstraint("rotation_revision >= 0", name="ck_photos_rotation_revision"),
        CheckConstraint("rotation_status IN ('ready', 'pending', 'processing', 'failed')", name="ck_photos_rotation_status"),
        Index("ix_photos_rotation_status_updated_at", rotation_status, rotation_updated_at),
        Index("ix_photos_retry_dispatch_at", retry_dispatch_at, postgresql_where=retry_dispatch_at.is_not(None)),
        Index("ix_photos_upload_dispatch_at", upload_dispatch_at, postgresql_where=upload_dispatch_at.is_not(None)),
        CheckConstraint("duration_ms >= 0", name="ck_photos_duration_ms_nonnegative"),
        Index(
            "ix_photos_gallery_id_display_name_lower",
            gallery_id,
            func.lower(display_name),
            unique=True,
        ),
        Index(
            "ix_photos_gallery_id_uploaded_at",
            gallery_id,
            uploaded_at,
        ),
    )


class MultipartCleanup(Base):
    """Unissued or abandoned multipart transfers, independent of photo lifetime."""

    __tablename__ = "multipart_cleanup"

    object_key: Mapped[str] = mapped_column(String, primary_key=True)
    upload_id: Mapped[str | None] = mapped_column(String(255))
    due_at: Mapped[datetime] = mapped_column(DateTime, index=True)


class PhotoUploadIntent(Base):
    """Retain a gallery-scoped replay key even after a terminal photo is cleaned up."""

    __tablename__ = "photo_upload_intents"

    gallery_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("galleries.id", ondelete="CASCADE"), primary_key=True)
    client_upload_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    photo_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("photos.id", ondelete="SET NULL"), unique=True)
    filename: Mapped[str] = mapped_column(String, nullable=False)
    file_size: Mapped[int] = mapped_column(Integer, nullable=False)
    content_type: Mapped[str] = mapped_column(String, nullable=False)


@event.listens_for(Photo, "before_insert")
def _set_default_display_name_before_insert(_, __, target: Photo) -> None:
    if target.display_name:
        return
    object_key = target.object_key or ""
    target.display_name = object_key.split("/", 1)[1] if "/" in object_key else (object_key or "file")
