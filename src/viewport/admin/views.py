"""Assemble explicit read-only pages instead of exposing model CRUD."""

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer
from starlette.exceptions import HTTPException
from starlette.requests import Request

from viewport.admin import queries as q
from viewport.admin.i18n import translate
from viewport.admin.operations import quota_version
from viewport.admin.recovery import media_version, object_state, retry_action
from viewport.dependencies import get_s3_client_instance
from viewport.models import AdminEvent, Gallery, Photo, Project, ShareLink, User
from viewport.models.gallery import PhotoUploadStatus as Status

SECTIONS = {"user": "Пользователи", "project": "Проекты", "gallery": "Галереи", "photo": "Медиафайлы", "share-link": "Ссылки", "issues": "Диагностика", "history": "Журнал"}
ISSUES = {"failed": "Ошибки обработки", "pending": "Загрузка дольше 30 мин", "processing": "Обработка дольше 30 мин", "rotation": "Ошибки поворота"}
FILTERS = {
    "user": {"admins": "Администраторы", "80": "От 80%", "95": "От 95%", "full": "Нет места", "reserved": "Есть резерв"},
    "project": {"deleted": "Удалённые", "all": "Включая удалённые"},
    "gallery": {"direct": "Только по прямой ссылке", "deleted": "Удалённые", "all": "Включая удалённые"},
    "photo": {"image": "Фото", "video": "Видео", "pending": "Загрузка", "processing": "Обработка", "failed": "Ошибка", "successful": "Готовы"},
    "share-link": {"project": "Проекты", "gallery": "Галереи", "expired": "Истекли", "disabled": "Отключены"},
    "issues": ISSUES,
    "history": {"errors": "Ошибки воркеров", "admins": "Действия администраторов"},
}
STATUS = {Status.PENDING: "Загрузка", Status.PROCESSING: "Обработка", Status.FAILED: "Ошибка", Status.SUCCESSFUL: "Готово"}
TABS = {"project": "Проекты", "gallery": "Галереи", "photo": "Медиа", "share-link": "Ссылки", "sessions": "Сессии", "history": "История"}


async def listing(db: AsyncSession, request: Request, kind: str, now: datetime, *, owner: UUID | None = None, parent: UUID | None = None) -> dict[str, Any]:
    params = request.query_params
    search = params.get("q", params.get("search", "")).strip()[:320]
    group = params.get("filter", "")
    if kind == "issues" and params.get("check") == "storage":
        return dict(await q.page(db, q.discrepancies(), q.window(request)), kind="storage")
    if kind == "user":
        stmt = q.users(search, group, params.get("sort", "fill"), params.get("dir") == "asc")
    elif kind in {"project", "gallery"}:
        stmt = q.collections(kind, owner, parent, search, group)
    elif kind in {"photo", "issues"}:
        stmt = q.media(owner, parent, search, group, now, issues=kind == "issues")
    elif kind == "share-link":
        stmt = q.links(owner, q.required_id(params["project"]) if params.get("project") else None, q.required_id(params["gallery"]) if params.get("gallery") else None, search, group, now)
    elif kind == "history":
        stmt = q.events(owner, failures=group == "errors")
        if group == "admins":
            stmt = stmt.where(AdminEvent.actor_id.is_not(None))
    elif kind == "sessions" and owner:
        stmt = q.sessions(owner)
    else:
        raise HTTPException(404, "Раздел не найден")
    data = await q.page(db, stmt, q.window(request))
    if kind in {"project", "gallery"}:
        data["sizes"] = await q.sizes(db, kind, [row[0].id for row in data["rows"]])
    if kind == "issues":
        data["recent"] = (await db.execute(q.events(failures=True).limit(6))).all()
    return dict(data, kind=kind, search=search, group=group)


async def user_detail(db: AsyncSession, request: Request, owner: UUID, now: datetime) -> dict[str, Any]:
    user = await db.get(User, owner, options=[defer(User.password_hash)])
    if not user:
        raise HTTPException(404, "Пользователь не найден")
    tab = request.query_params.get("tab", "project")
    if tab not in TABS:
        raise HTTPException(404, "Вкладка не найдена")
    data = await listing(db, request, tab, now, owner=owner)
    if request.query_params.get("check"):
        used, held, deleting = await q.accounting(db, owner)
        data.update(checked=(used, held), deleting=deleting, version=quota_version(user, used, held))
    return dict(data, user=user, title=user.email, tabs=TABS)


async def detail(db: AsyncSession, request: Request, kind: str, pk: UUID, now: datetime) -> dict[str, Any]:
    if kind == "user":
        return await user_detail(db, request, pk, now)
    if kind in {"project", "gallery"}:
        model = Project if kind == "project" else Gallery
        row = (await db.execute(q.collections(kind, None, None, "", "all").where(model.id == pk))).one_or_none()
        if row:
            child = "gallery" if kind == "project" else "photo"
            data = await listing(db, request, child, now, parent=pk)
            summary = (await q.sizes(db, kind, [pk])).get(pk)
            return dict(data, row=row, item=row[0], title=row[0].name or translate(request, "Без названия"), summary=summary)
    if kind == "share-link":
        row = (await db.execute(q.links(None, None, None, "", "", now).where(ShareLink.id == pk))).one_or_none()
        if row:
            return {"row": row, "link": row[0], "title": row[0].label or row.title or translate(request, "Ссылка")}
    if kind == "photo":
        row = (await db.execute(q.media(None, None, "", "", now).where(Photo.id == pk))).one_or_none()
        if row:
            photo = row[0]
            return {"row": row, "photo": photo, "title": photo.display_name, "retry": retry_action(photo, now) if not row.is_deleted else None, "version": media_version(photo)}
    raise HTTPException(404, "Запись не найдена или уже удалена")


async def inspect_media(photo: Photo, data: dict[str, Any], request: Request) -> None:
    assets = {
        "Оригинал": photo.object_key,
        "Миниатюра": photo.thumbnail_object_key if photo.thumbnail_object_key != photo.object_key else None,
        "Воспроизведение": photo.playback_object_key,
        "Поворот": photo.rotated_object_key,
        "Для публикации": photo.publication_object_key,
    }
    data["assets"] = {label: key for label, key in assets.items() if key}
    if request.query_params.get("inspect"):
        data["checks"] = {key: await object_state(key, photo.file_size if key == photo.object_key else None) for key in data["assets"].values()}
    if request.query_params.get("thumb") and assets["Миниатюра"] and photo.status == Status.SUCCESSFUL:
        data["thumbnail"] = await get_s3_client_instance().generate_presigned_url_async(photo.thumbnail_object_key, expires_in=300)
