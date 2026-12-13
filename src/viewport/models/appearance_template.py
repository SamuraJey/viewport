import uuid

from sqlalchemy import CheckConstraint, ForeignKey, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from viewport.models.db import Base


class AppearanceColumns:
    cover_display_option: Mapped[str] = mapped_column(String(32), default="centered_title", server_default="centered_title")
    public_photo_spacing: Mapped[str] = mapped_column(String(16), default="medium", server_default="medium")
    public_color_scheme: Mapped[str] = mapped_column(String(16), default="light", server_default="light")
    title_font: Mapped[str] = mapped_column(String(16), default="pt_sans", server_default="pt_sans")
    title_position: Mapped[str] = mapped_column(String(16), default="auto", server_default="auto")


def appearance_checks(table: str) -> tuple[CheckConstraint, ...]:
    return (
        CheckConstraint("cover_display_option IN ('centered_title', 'text_block', 'minimalist')", name=f"ck_{table}_cover_display_option"),
        CheckConstraint("public_photo_spacing IN ('small', 'medium', 'large')", name=f"ck_{table}_public_photo_spacing"),
        CheckConstraint("public_color_scheme IN ('light', 'dark')", name=f"ck_{table}_public_color_scheme"),
        CheckConstraint("title_font IN ('pt_sans', 'pt_serif', 'oswald')", name=f"ck_{table}_title_font"),
        CheckConstraint(
            "title_position IN ('auto', 'top_left', 'top_center', 'top_right', 'middle_left', 'middle_center', "
            "'middle_right', 'bottom_left', 'bottom_center', 'bottom_right')",
            name=f"ck_{table}_title_position",
        ),
    )


class AppearanceTemplate(AppearanceColumns, Base):
    __tablename__ = "appearance_templates"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(64))
    __table_args__ = (
        *appearance_checks(__tablename__),
        UniqueConstraint("owner_id", "name", name="uq_appearance_templates_owner_name"),
    )
