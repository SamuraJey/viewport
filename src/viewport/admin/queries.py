"""Read models for the operations console. No lazy relationships or S3 calls in lists."""

from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import Numeric, Select, and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, defer
from starlette.exceptions import HTTPException
from starlette.requests import Request

from viewport.models import AdminEvent, Gallery, Photo, Project, RefreshTokenSession, ShareLink, User
from viewport.models.gallery import PhotoUploadStatus as Status

PAGE_SIZE = 30
USAGE = User.storage_used + User.storage_reserved
FREE = User.storage_quota - USAGE
FILL = case((User.storage_quota == 0, 1), else_=USAGE.cast(Numeric) / func.nullif(User.storage_quota, 0))
CHARGED = (Status.SUCCESSFUL, Status.PROCESSING)
USER_FILTERS = {"admins": User.is_admin, "80": FILL >= 0.8, "95": FILL >= 0.95, "full": FREE <= 0, "reserved": User.storage_reserved > 0}
USER_SORTS = {"fill": FILL, "used": User.storage_used, "free": FREE, "quota": User.storage_quota, "date": User.created_at, "email": User.email}


def identifier(value: str) -> UUID | None:
    try:
        return UUID(value)
    except ValueError:
        return None


def required_id(value: str) -> UUID:
    result = identifier(value)
    if not result:
        raise HTTPException(404, "Запись не найдена")
    return result


def window(request: Request) -> int:
    try:
        return min(max(int(request.query_params.get("page", "1")), 1), 1000000)
    except ValueError:
        return 1


async def page(db: AsyncSession, stmt: Select, number: int) -> dict[str, Any]:
    rows = (await db.execute(stmt.limit(PAGE_SIZE + 1).offset((number - 1) * PAGE_SIZE))).all()
    more = len(rows) > PAGE_SIZE
    return {"rows": rows[:PAGE_SIZE] if more else rows, "page": number, "more": more}


def matching(value: str, *columns: Any) -> Any:
    return or_(*(col.icontains(value, autoescape=True) for col in columns))


def users(search: str, group: str, order: str, ascending: bool) -> Select:
    # Determine the page first: the correlated aggregates run only for visible users.
    projects = select(func.count()).where(Project.owner_id == User.id, ~Project.is_deleted).scalar_subquery()
    galleries = select(func.count()).where(Gallery.owner_id == User.id, ~Gallery.is_deleted).scalar_subquery()
    files = select(func.count()).select_from(Photo).join(Photo.gallery).where(Gallery.owner_id == User.id, ~Gallery.is_deleted).scalar_subquery()
    stmt = select(User, projects.label("projects"), galleries.label("galleries"), files.label("files")).options(defer(User.password_hash))
    if group in USER_FILTERS:
        stmt = stmt.where(USER_FILTERS[group])
    if search:
        stmt = stmt.where(or_(matching(search, User.email, User.display_name), User.id == identifier(search)))
    column = USER_SORTS.get(order, FILL)
    return stmt.order_by(column.asc() if ascending else column.desc(), User.id)


def concerns(now: datetime) -> dict[str, Any]:
    return {
        "failed": Photo.status == Status.FAILED,
        "pending": and_(Photo.status == Status.PENDING, Photo.uploaded_at < now - timedelta(minutes=30)),
        "processing": and_(Photo.status == Status.PROCESSING, Photo.uploaded_at < now - timedelta(minutes=30)),
        "rotation": Photo.rotation_status == "failed",
    }


async def overview(db: AsyncSession, now: datetime) -> dict[str, Any]:
    totals = (await db.execute(select(func.count(User.id).label("users"), func.sum(User.storage_used).label("used"), func.sum(User.storage_reserved).label("reserved")))).one()
    counts = (
        await db.execute(select(*(func.count().filter(condition).label(key) for key, condition in concerns(now).items())).select_from(Photo).join(Photo.gallery).where(~Gallery.is_deleted))
    ).one()
    top = (await db.execute(users("", "80", "fill", False).limit(6))).all()
    return {"totals": totals, "counts": counts._mapping, "rows": top}


def storage_by_owner() -> Select:
    # Deleted galleries remain charged until their worker releases the bytes.
    return (
        select(
            Gallery.owner_id,
            func.sum(Photo.file_size).filter(Photo.status.in_(CHARGED)).label("used"),
            func.sum(Photo.file_size).filter(Photo.status == Status.PENDING).label("held"),
            func.bool_or(Gallery.is_deleted).label("deleting"),
        )
        .select_from(Gallery)
        .outerjoin(Gallery.photos)
        .group_by(Gallery.owner_id)
    )


async def accounting(db: AsyncSession, owner: UUID) -> tuple[int, int, bool]:
    row = (await db.execute(storage_by_owner().where(Gallery.owner_id == owner))).one_or_none()
    if not row:
        return 0, 0, False
    return int(row.used or 0), int(row.held or 0), bool(row.deleting)


def discrepancies() -> Select:
    # Expensive full comparison only on explicit request, not on dashboard load.
    totals = storage_by_owner().subquery()
    used, held = func.coalesce(totals.c.used, 0), func.coalesce(totals.c.held, 0)
    return (
        select(User.id, User.email, User.storage_used, User.storage_reserved, used.label("used"), held.label("held"))
        .outerjoin(totals, totals.c.owner_id == User.id)
        .where(totals.c.deleting.is_not(True), or_(used != User.storage_used, held != User.storage_reserved))
        .order_by(User.email)
    )


def collections(kind: str, owner: UUID | None, parent: UUID | None, search: str, group: str) -> Select:
    gallery = kind == "gallery"
    model = Gallery if gallery else Project
    stmt = select(model, User.email).join(User, User.id == model.owner_id)
    if gallery:
        stmt = stmt.outerjoin(Project, Gallery.project_id == Project.id).add_columns(Project.name.label("project_name"))
        if parent:
            stmt = stmt.where(Gallery.project_id == parent)
        if group == "direct":
            stmt = stmt.where(Gallery.project_visibility == "direct_only")
    if owner:
        stmt = stmt.where(model.owner_id == owner)
    if group != "all":
        stmt = stmt.where(model.is_deleted.is_(group == "deleted"))
    if search:
        stmt = stmt.where(or_(matching(search, model.name, User.email), model.id == identifier(search)))
    return stmt.order_by(model.created_at.desc(), model.id)


async def sizes(db: AsyncSession, kind: str, ids: list[UUID]) -> dict[UUID, Any]:
    if not ids:
        return {}
    key = Gallery.project_id if kind == "project" else Gallery.id
    stmt = (
        select(key, func.count(func.distinct(Gallery.id)).label("galleries"), func.count(Photo.id).label("files"), func.sum(Photo.file_size).filter(Photo.status.in_(CHARGED)).label("size"))
        .select_from(Gallery)
        .outerjoin(Gallery.photos)
        .where(key.in_(ids))
        .group_by(key)
    )
    if kind == "project":
        stmt = stmt.where(~Gallery.is_deleted)
    return {row[0]: row for row in await db.execute(stmt) if row[0] is not None}


def media(owner: UUID | None, gallery: UUID | None, search: str, group: str, now: datetime, issues: bool = False) -> Select:
    stmt = select(Photo, Gallery.name.label("gallery_name"), Gallery.owner_id, User.email, Gallery.is_deleted).join(Photo.gallery).join(User, Gallery.owner_id == User.id)
    if owner:
        stmt = stmt.where(Gallery.owner_id == owner)
    if gallery:
        stmt = stmt.where(Gallery.id == gallery)
    if search:
        stmt = stmt.where(or_(matching(search, Photo.display_name, User.email, Gallery.name, Photo.object_key), Photo.id == identifier(search)))
    if issues:
        conditions = concerns(now)
        stmt = stmt.where(~Gallery.is_deleted, conditions[group] if group in conditions else or_(*conditions.values()))
    elif group in ("image", "video"):
        stmt = stmt.where(Photo.media_type == group)
    elif group in ("pending", "processing", "failed", "successful"):
        stmt = stmt.where(Photo.status == Status[group.upper()])
    return stmt.order_by(Photo.uploaded_at.desc(), Photo.id)


def links(owner: UUID | None, project: UUID | None, gallery: UUID | None, search: str, group: str, now: datetime) -> Select:
    owner_id = func.coalesce(Gallery.owner_id, Project.owner_id)
    stmt = (
        select(
            ShareLink,
            User.email,
            owner_id.label("owner_id"),
            func.coalesce(Gallery.name, Project.name).label("title"),
            func.coalesce(Gallery.is_deleted, Project.is_deleted).label("deleted"),
            ShareLink.password_hash.is_not(None).label("protected"),
        )
        .options(defer(ShareLink.password_hash))
        .outerjoin(Gallery, ShareLink.gallery_id == Gallery.id)
        .outerjoin(Project, ShareLink.project_id == Project.id)
        .join(User, User.id == owner_id)
    )
    if owner:
        stmt = stmt.where(owner_id == owner)
    if project:
        stmt = stmt.where(ShareLink.project_id == project)
    if gallery:
        stmt = stmt.where(ShareLink.gallery_id == gallery)
    if search:
        slug = search.partition("/share/")[2].split("/")[0].split("?")[0].split("#")[0] if "/share/" in search else search
        stmt = stmt.where(or_(ShareLink.id == identifier(slug), matching(search, ShareLink.label, User.email, Gallery.name, Project.name)))
    if group == "expired":
        stmt = stmt.where(ShareLink.expires_at <= now)
    elif group == "disabled":
        stmt = stmt.where(~ShareLink.is_active)
    elif group in ("project", "gallery"):
        stmt = stmt.where(ShareLink.scope_type == group)
    return stmt.order_by(ShareLink.created_at.desc(), ShareLink.id)


def events(owner: UUID | None = None, failures: bool = False) -> Select:
    actor = aliased(User)
    stmt = select(AdminEvent, actor.email.label("actor"), User.email).outerjoin(actor, actor.id == AdminEvent.actor_id).outerjoin(User, User.id == AdminEvent.owner_id)
    if owner:
        stmt = stmt.where(AdminEvent.owner_id == owner)
    if failures:
        stmt = stmt.where(AdminEvent.actor_id.is_(None))
    return stmt.order_by(AdminEvent.created_at.desc(), AdminEvent.id.desc())


def sessions(owner: UUID) -> Select:
    token = RefreshTokenSession
    return (
        select(token.issued_at, token.expires_at)
        .where(token.user_id == owner, token.revoked_at.is_(None), token.used_at.is_(None), token.expires_at > datetime.now(UTC))
        .order_by(token.issued_at.desc(), token.family_id)
    )


async def search_all(db: AsyncSession, search: str, now: datetime) -> dict[str, Any]:
    statements = {
        "user": select(User.id, User.email).where(or_(matching(search, User.email, User.display_name), User.id == identifier(search))).order_by(User.email),
        "project": collections("project", None, None, search, "").with_only_columns(Project.id, Project.name),
        "gallery": collections("gallery", None, None, search, "").with_only_columns(Gallery.id, Gallery.name),
        "share-link": links(None, None, None, search, "", now).with_only_columns(ShareLink.id, func.coalesce(ShareLink.label, Project.name, Gallery.name)),
    }
    if photo_id := identifier(search):
        statements["photo"] = select(Photo.id, Photo.display_name).where(Photo.id == photo_id)
    return {kind: (await db.execute(stmt.limit(5))).all() for kind, stmt in statements.items()}
