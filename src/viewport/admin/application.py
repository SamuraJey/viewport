import os
import secrets
from collections.abc import Awaitable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from sqladmin import Admin
from sqladmin.authentication import login_required
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import RedirectResponse, Response
from starlette.staticfiles import StaticFiles

from viewport.admin import queries, views
from viewport.admin.operations import ACTIONS, GIB, change_link, change_user
from viewport.admin.recovery import recover

ROOT = Path(__file__).resolve().parent


def size(value: int | None) -> str:
    amount = float(value or 0)
    units = ("Б", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB")
    index = 0
    while index < len(units) - 1:
        if abs(amount) < 1024:
            break
        amount /= 1024
        index += 1
    unit = units[index]
    return f"{amount:.2f}".rstrip("0").rstrip(".").replace(".", ",") + " " + unit


def event_value(value: str, action: str) -> str:
    if action == "quota":
        return size(int(value))
    if action == "reconcile":
        used, held = value.split(":")
        return f"{size(int(used))}, резерв {size(int(held))}"
    return value


def stamp(value: datetime | None) -> str:
    if not value:
        return "—"
    return (value.astimezone(UTC) if value.tzinfo else value).strftime("%d.%m.%Y %H:%M")


def elapsed(start: datetime, now: datetime) -> str:
    seconds = int((now - start).total_seconds())
    if seconds < 0:
        return "Проверьте время загрузки"
    if seconds < 60:
        return "только что"
    if seconds < 3600:
        return f"{seconds // 60} мин назад"
    if seconds < 86400:
        return f"{seconds // 3600} ч {seconds % 3600 // 60} мин назад"
    return f"{seconds // 86400} дн. назад"


class ViewportAdmin(Admin):
    """SQLAdmin owns the mount, templates and login. Only explicit commands can write."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        kwargs["templates_dir"] = str(ROOT / "templates")
        super().__init__(*args, **kwargs)
        grafana = os.environ.get("ADMIN_GRAFANA_URL", "")
        self.templates.env.filters.update(size=size, event_value=event_value, stamp=stamp, elapsed=elapsed)
        self.templates.env.globals.update(
            root=self.base_url,
            rotations={"ready": "готово", "pending": "в очереди", "processing": "обработка", "failed": "ошибка"},
            reasons={
                "Invalid image file": "Файл изображения повреждён или не поддерживается",
                "Processing failed": "Не удалось обработать изображение",
                "Video processing failed": "Не удалось обработать видео",
                "File not found in S3": "Оригинал не найден в S3",
                "S3 read failed": "Не удалось прочитать оригинал из S3",
                "S3 download failed": "Не удалось загрузить видео из S3",
                "Could not save rotation. Please retry.": "Не удалось сохранить поворот",
            },
            sections=views.SECTIONS,
            statuses=views.STATUS,
            filters=views.FILTERS,
            issues=views.ISSUES,
            actions=ACTIONS,
            gib=GIB,
            grafana=grafana if urlsplit(grafana).scheme in {"https", "http"} else "",
        )
        self.admin.mount("/console-assets", StaticFiles(directory=ROOT / "static"), name="console-assets")
        self.admin.router.add_route("/actions/{action}/{target:uuid}", self.command, methods=["POST"], name="command")

        async def http_exception(request: Request, exc: Exception) -> Response | Awaitable[Response]:
            if not isinstance(exc, HTTPException):
                raise TypeError(f"Expected HTTPException, got {type(exc)}")
            response = await self.templates.TemplateResponse(request, "sqladmin/error.html", {"status_code": exc.status_code, "message": exc.detail}, status_code=exc.status_code)
            if exc.headers:
                response.headers.update(exc.headers)
            return response

        self.admin.exception_handlers = {HTTPException: http_exception}

    async def _render(self, request: Request, template: str, section: str, now: datetime, data: dict[str, Any]) -> Response:
        if "csrf" not in request.session:
            request.session["csrf"] = secrets.token_urlsafe(32)
        data.update(section=section, now=now, csrf=request.session["csrf"], notice=request.session.pop("notice", None))
        response = await self.templates.TemplateResponse(request, template + ".html", data)
        response.headers.update({"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY"})
        return response

    @login_required
    async def index(self, request: Request) -> Response:
        now = datetime.now(UTC).replace(tzinfo=None)
        async with self.session_maker() as db:
            search = request.query_params.get("q", "").strip()[:320]
            if search:
                data = {"search": search, "results": await queries.search_all(db, search, now)}
            else:
                data = await queries.overview(db, now)
        return await self._render(request, "index", "home", now, data)

    @login_required
    async def list(self, request: Request) -> Response:
        kind = request.path_params["identity"]
        now = datetime.now(UTC).replace(tzinfo=None)
        async with self.session_maker() as db:
            data = await views.listing(db, request, kind, now)
        return await self._render(request, "list", kind, now, data)

    @login_required
    async def details(self, request: Request) -> Response:
        kind = request.path_params["identity"]
        now = datetime.now(UTC).replace(tzinfo=None)
        async with self.session_maker() as db:
            data = await views.detail(db, request, kind, queries.required_id(request.path_params["pk"]), now)
        if kind == "photo":
            await views.inspect_media(data["photo"], data, request)
        return await self._render(request, "collection" if kind in {"project", "gallery"} else kind, kind, now, data)

    @login_required
    async def command(self, request: Request) -> Response:
        action, target = request.path_params["action"], request.path_params["target"]
        actor = UUID(request.session["user_id"])
        form = await request.form(max_fields=10, max_files=0)
        token = request.session.get("csrf")
        if not token or not secrets.compare_digest(token.encode(), str(form.get("csrf", "")).encode()):
            raise HTTPException(403, "Форма устарела. Обновите страницу.")
        if form.get("confirm") != "yes":
            raise HTTPException(422, "Подтвердите действие.")
        async with self.session_maker() as db:
            if action in {"quota", "reconcile", "role", "revoke"}:
                kind = "user"
                await change_user(db, actor, target, action, form)
            elif action in {"extend", "disable"}:
                kind = "share-link"
                await change_link(db, actor, target, action, form)
            elif action in {"retry", "rotate"}:
                kind = "photo"
                await recover(db, actor, target, action, form)
            else:
                raise HTTPException(404)
            await db.commit()
        request.session["notice"] = f"{ACTIONS[action]}: {'задача отправлена' if kind == 'photo' else 'готово'}."
        return RedirectResponse(f"{self.base_url}/{kind}/details/{target}", status_code=303)
