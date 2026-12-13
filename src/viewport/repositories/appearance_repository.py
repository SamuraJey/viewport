from uuid import UUID

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert

from viewport.models.appearance_template import AppearanceTemplate
from viewport.repositories.base_repository import BaseRepository
from viewport.schemas.appearance import TemplateCreate


class AppearanceRepository(BaseRepository):
    async def list_templates(self, owner_id: UUID) -> list[AppearanceTemplate]:
        stmt = select(AppearanceTemplate).where(AppearanceTemplate.owner_id == owner_id).order_by(AppearanceTemplate.name)
        return await self._finish_read(list(await self.db.scalars(stmt)))

    async def create_template(self, owner_id: UUID, data: TemplateCreate) -> AppearanceTemplate | None:
        stmt = insert(AppearanceTemplate).values(owner_id=owner_id, name=data.name, **data.style.model_dump()).on_conflict_do_nothing(index_elements=["owner_id", "name"]).returning(AppearanceTemplate)
        template = await self.db.scalar(stmt)
        await self.db.commit()
        return template

    async def delete_template(self, owner_id: UUID, template_id: UUID) -> bool:
        stmt = delete(AppearanceTemplate).where(AppearanceTemplate.id == template_id, AppearanceTemplate.owner_id == owner_id)
        removed = await self.db.scalar(stmt.returning(AppearanceTemplate.id))
        await self.db.commit()
        return removed is not None
