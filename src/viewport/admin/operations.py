"""Explicit, single-target commands. Never bind ORM properties from request keys."""

import re
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import UUID

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import FormData
from starlette.exceptions import HTTPException

from viewport.admin.queries import accounting
from viewport.models import AdminEvent, Gallery, Project, ShareLink, User
from viewport.repositories.refresh_token_repository import RefreshTokenRepository
from viewport.services.account_deletion import delete_account

GIB = 1024**3
UNITS = {"GiB": GIB, "TiB": 1024 * GIB}
STALE = "Данные изменились. Обновите страницу и проверьте значения ещё раз."
ACTIONS = {
    "quota": "Изменение лимита",
    "reconcile": "Сверка счётчиков",
    "role": "Изменение роли",
    "revoke": "Отзыв сессий",
    "delete-user": "Удаление учётной записи",
    "disable": "Отключение ссылки",
    "extend": "Продление ссылки",
    "retry": "Повтор обработки",
    "rotate": "Повтор поворота",
    "enqueue_error": "Ошибка отправки в очередь",
    "image_error": "Ошибка изображения",
    "video_error": "Ошибка видео",
    "rotation_error": "Ошибка поворота",
    "expired_upload": "Загрузка не подтверждена",
}


def parse_quota(form: FormData, current: int) -> int:
    amount = str(form.get("amount", "")).strip().replace(",", ".")
    unit = UNITS.get(str(form.get("unit", "")))
    if not unit or not re.fullmatch(r"[0-9]{1,10}(?:\.[0-9]{1,6})?", amount):
        raise HTTPException(422, "Укажите положительное число в GiB или TiB, до шести знаков после запятой.")
    value = int(Decimal(amount) * unit)
    if form.get("mode", "set") not in ("set", "add"):
        raise HTTPException(422, "Выберите действие с лимитом.")
    if form.get("mode") == "add":
        value += current
    if not 0 < value < 2**63:
        raise HTTPException(422, "Лимит вне допустимого диапазона.")
    return value


def expect(form: FormData, value: str) -> None:
    if form.get("version") != value:
        raise HTTPException(409, STALE)


def quota_version(user: User, used: int, reserved: int) -> str:
    return f"{user.storage_used}:{user.storage_reserved}:{used}:{reserved}"


async def _delete_user(db: AsyncSession, actor: UUID, target: UUID, form: FormData) -> None:
    if actor == target:
        raise HTTPException(409, "Нельзя удалить собственную учётную запись из панели управления.")
    # Lock in the same order as role changes, and recheck the actor after locking.
    stmt = select(User.id, User.is_admin, User.email).where(User.id.in_((actor, target))).order_by(User.id).with_for_update()
    users = {user.id: user for user in await db.execute(stmt)}
    if actor not in users or not users[actor].is_admin:
        raise HTTPException(403, "Нет доступа к панели управления.")
    user = users.get(target)
    if user is None:
        raise HTTPException(404, "Пользователь не найден")
    if form.get("email") != user.email:
        raise HTTPException(422, "Введите адрес почты точно так, как он указан в учётной записи.")
    if not await delete_account(db, target, expected_email=user.email):
        raise HTTPException(409, STALE)
    db.add(AdminEvent(actor_id=actor, owner_id=target, target_id=target, action="delete-user", after="Удалено"))


async def change_user(db: AsyncSession, actor: UUID, target: UUID, action: str, form: FormData) -> None:
    if action == "delete-user":
        await _delete_user(db, actor, target, form)
        return
    if action == "role":
        # Serialize all role changes, including concurrent attempts to demote the last two admins.
        locked = (await db.scalars(select(User).where(or_(User.is_admin, User.id == target)).order_by(User.id).with_for_update())).all()
        user = next((u for u in locked if u.id == target), None)
    else:
        user = await db.get(User, target, with_for_update=True)
    if user is None:
        raise HTTPException(404, "Пользователь не найден")
    event = AdminEvent(actor_id=actor, owner_id=target, target_id=target, action=action)
    if action == "quota":
        expect(form, str(user.storage_quota))
        value = parse_quota(form, user.storage_quota)
        if value < user.storage_used + user.storage_reserved:
            raise HTTPException(409, "Новый лимит меньше занятого места с учётом активных загрузок.")
        if value == user.storage_quota:
            raise HTTPException(422, "Укажите новый лимит.")
        event.before, event.after = str(user.storage_quota), str(value)
        user.storage_quota = value
    elif action == "reconcile":
        used, reserved, deleting = await accounting(db, target)
        expect(form, quota_version(user, used, reserved))
        if deleting or (used, reserved) == (user.storage_used, user.storage_reserved):
            raise HTTPException(409, "Сверка недоступна: идёт удаление или нет расхождений.")
        event.before, event.after = f"{user.storage_used}:{user.storage_reserved}", f"{used}:{reserved}"
        user.storage_used, user.storage_reserved = used, reserved
    elif action == "role":
        expect(form, str(int(user.is_admin)))
        if user.is_admin and len(locked) == 1:
            raise HTTPException(409, "Нельзя снять права последнего администратора.")
        if target == actor:
            raise HTTPException(409, "Собственные права может изменить только другой администратор.")
        event.before, event.after = ("Администратор", "Фотограф") if user.is_admin else ("Фотограф", "Администратор")
        user.is_admin = not user.is_admin
    elif action == "revoke":
        count = await RefreshTokenRepository(db).revoke_all_for_user(target, lock_user=False)
        event.after = f"Отозвано refresh-токенов: {count}"
    else:
        raise HTTPException(404)
    db.add(event)


async def change_link(db: AsyncSession, actor: UUID, target: UUID, action: str, form: FormData) -> None:
    link = await db.get(ShareLink, target, with_for_update=True)
    if not link:
        raise HTTPException(404, "Ссылка не найдена")
    parent = await db.get(Gallery, link.gallery_id) if link.gallery_id else await db.get(Project, link.project_id)
    if not parent or parent.is_deleted:
        raise HTTPException(409, "Проект или галерея удалены.")
    expect(form, link.updated_at.isoformat())
    event = AdminEvent(actor_id=actor, owner_id=parent.owner_id, target_id=target, action=action)
    if action == "disable" and link.is_active:
        event.before, event.after = "Включена", "Отключена"
        link.is_active = False
    elif action == "extend" and link.is_active and link.expires_at:
        days = str(form.get("days"))
        if days not in {"7", "30", "90"}:
            raise HTTPException(422, "Выберите срок продления.")
        event.before = link.expires_at.isoformat()
        link.expires_at = max(datetime.now(UTC).replace(tzinfo=None), link.expires_at) + timedelta(days=int(days))
        event.after = link.expires_at.isoformat()
    else:
        raise HTTPException(409, STALE)
    db.add(event)
