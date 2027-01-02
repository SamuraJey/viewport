"""persist photo upload intents and dispatch

Revision ID: 59e2f7240ebb
Revises: a1048a605d33
Create Date: 2027-01-02 00:33:15.511900

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "59e2f7240ebb"
down_revision: str | Sequence[str] | None = "a1048a605d33"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        "photo_upload_intents",
        sa.Column("gallery_id", sa.UUID(), nullable=False),
        sa.Column("client_upload_id", sa.UUID(), nullable=False),
        sa.Column("photo_id", sa.UUID(), nullable=True),
        sa.Column("filename", sa.String(), nullable=False),
        sa.Column("file_size", sa.Integer(), nullable=False),
        sa.Column("content_type", sa.String(), nullable=False),
        sa.ForeignKeyConstraint(["gallery_id"], ["galleries.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["photo_id"], ["photos.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("gallery_id", "client_upload_id"),
        sa.UniqueConstraint("photo_id"),
    )
    op.add_column("photos", sa.Column("upload_expires_at", sa.DateTime(), nullable=True))
    op.add_column("photos", sa.Column("upload_dispatch_at", sa.DateTime(), nullable=True))
    # A pre-deploy request may have committed processing but failed to publish.
    # Redelivery of already queued work is safe; admin attempts use their own marker.
    op.execute("UPDATE photos SET upload_dispatch_at = timezone('UTC', now()) WHERE status = 4 AND processing_attempt IS NULL")
    op.create_index("ix_photos_upload_dispatch_at", "photos", ["upload_dispatch_at"], postgresql_where=sa.text("upload_dispatch_at IS NOT NULL"))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index("ix_photos_upload_dispatch_at", table_name="photos")
    op.drop_column("photos", "upload_dispatch_at")
    op.drop_column("photos", "upload_expires_at")
    op.drop_table("photo_upload_intents")
