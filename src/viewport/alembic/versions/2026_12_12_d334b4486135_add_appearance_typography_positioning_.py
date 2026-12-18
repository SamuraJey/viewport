"""add appearance typography positioning and templates

Revision ID: d334b4486135
Revises: 0fbd63131c5c
Create Date: 2026-12-12 22:46:06.738087

"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "d334b4486135"
down_revision: Union[str, Sequence[str], None] = "0fbd63131c5c"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        "appearance_templates",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("owner_id", sa.UUID(), nullable=False),
        sa.Column("name", sa.String(length=64), nullable=False),
        sa.Column("cover_display_option", sa.String(length=32), server_default="centered_title", nullable=False),
        sa.Column("public_photo_spacing", sa.String(length=16), server_default="medium", nullable=False),
        sa.Column("public_color_scheme", sa.String(length=16), server_default="light", nullable=False),
        sa.Column("title_font", sa.String(length=16), server_default="pt_sans", nullable=False),
        sa.Column("title_position", sa.String(length=16), server_default="auto", nullable=False),
        sa.CheckConstraint("cover_display_option IN ('centered_title', 'text_block', 'minimalist')", name="ck_appearance_templates_cover_display_option"),
        sa.CheckConstraint("public_color_scheme IN ('light', 'dark')", name="ck_appearance_templates_public_color_scheme"),
        sa.CheckConstraint("public_photo_spacing IN ('small', 'medium', 'large')", name="ck_appearance_templates_public_photo_spacing"),
        sa.CheckConstraint("title_font IN ('pt_sans', 'pt_serif', 'oswald')", name="ck_appearance_templates_title_font"),
        sa.CheckConstraint(
            "title_position IN ('auto', 'top_left', 'top_center', 'top_right', 'middle_left', 'middle_center', 'middle_right', 'bottom_left', 'bottom_center', 'bottom_right')",
            name="ck_appearance_templates_title_position",
        ),
        sa.ForeignKeyConstraint(["owner_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("owner_id", "name", name="uq_appearance_templates_owner_name"),
    )
    for table in ("galleries", "projects"):
        op.add_column(table, sa.Column("title_font", sa.String(length=16), server_default="pt_sans", nullable=False))
        op.add_column(table, sa.Column("title_position", sa.String(length=16), server_default="auto", nullable=False))
        op.create_check_constraint(f"ck_{table}_title_font", table, "title_font IN ('pt_sans', 'pt_serif', 'oswald')")
        op.create_check_constraint(
            f"ck_{table}_title_position",
            table,
            "title_position IN ('auto', 'top_left', 'top_center', 'top_right', 'middle_left', 'middle_center', 'middle_right', 'bottom_left', 'bottom_center', 'bottom_right')",
        )


def downgrade() -> None:
    """Downgrade schema."""
    for table in ("projects", "galleries"):
        op.drop_constraint(f"ck_{table}_title_position", table, type_="check")
        op.drop_constraint(f"ck_{table}_title_font", table, type_="check")
        op.drop_column(table, "title_position")
        op.drop_column(table, "title_font")
    op.drop_table("appearance_templates")
