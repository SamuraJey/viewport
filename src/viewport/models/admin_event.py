import uuid
from datetime import UTC, datetime

from sqlalchemy import DateTime, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from viewport.models.db import Base


class AdminEvent(Base):
    """Small, typed summaries only. Targets can outlive their source rows."""

    __tablename__ = "admin_events"
    __table_args__ = (Index("ix_admin_events_owner_time", "owner_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(UTC), index=True)
    actor_id: Mapped[uuid.UUID | None]
    owner_id: Mapped[uuid.UUID]
    target_id: Mapped[uuid.UUID]
    action: Mapped[str] = mapped_column(String(32))
    before: Mapped[str] = mapped_column(String(255), default="")
    after: Mapped[str] = mapped_column(String(255), default="")
