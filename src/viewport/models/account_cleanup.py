import uuid
from datetime import datetime

from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from viewport.models.db import Base


class AccountCleanup(Base):
    """Gallery prefixes that must survive gallery, project or account deletion."""

    __tablename__ = "account_cleanup"

    gallery_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)
    final_pass: Mapped[bool] = mapped_column(server_default="false")
