"""Persist multipart operation leases and cleanup.

Revision ID: 431a35ac782c
Revises: 59e2f7240ebb
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "431a35ac782c"
down_revision: str | Sequence[str] | None = "59e2f7240ebb"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "multipart_cleanup",
        sa.Column("object_key", sa.String(), primary_key=True),
        sa.Column("upload_id", sa.String(255)),
        sa.Column("due_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_multipart_cleanup_due_at", "multipart_cleanup", ["due_at"])
    op.add_column("photos", sa.Column("multipart_operation", sa.String(12)))
    op.add_column("photos", sa.Column("multipart_operation_token", sa.UUID()))
    op.add_column("photos", sa.Column("multipart_operation_until", sa.DateTime()))
    op.add_column("photos", sa.Column("multipart_accepted_id", sa.String(255)))
    op.execute("INSERT INTO account_cleanup (gallery_id) SELECT id FROM galleries WHERE is_deleted ON CONFLICT (gallery_id) DO NOTHING")


def downgrade() -> None:
    op.drop_column("photos", "multipart_accepted_id")
    op.drop_column("photos", "multipart_operation_until")
    op.drop_column("photos", "multipart_operation_token")
    op.drop_column("photos", "multipart_operation")
    op.drop_index("ix_multipart_cleanup_due_at", table_name="multipart_cleanup")
    op.drop_table("multipart_cleanup")
