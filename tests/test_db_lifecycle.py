import asyncio
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from fastapi.routing import APIRoute, Dependant
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from tests.zip_helpers import mock_zip_s3
from viewport.api.auth import router as auth_router
from viewport.api.gallery import router as gallery_router
from viewport.api.photo import router as photo_router
from viewport.api.project import router as project_router
from viewport.api.public import router as public_router
from viewport.api.selection import router as selection_router
from viewport.api.sharelink import router as sharelink_router
from viewport.api.user import router as user_router
from viewport.db_metrics import DB_CONNECTION_CHECKOUT_DURATION_SECONDS, DB_CONNECTIONS_CHECKED_OUT, instrument_connection_pool
from viewport.models.db import get_db
from viewport.models.gallery import Photo, PhotoUploadStatus
from viewport.models.user import User
from viewport.repositories.downloads import DownloadRepository
from viewport.repositories.sharelink_repository import ShareLinkRepository
from viewport.services.redis_service import get_redis_service
from viewport.sharelink_access import SHARE_PASSWORD_HEADER

ROUTERS = (
    auth_router,
    gallery_router,
    photo_router,
    project_router,
    sharelink_router,
    public_router,
    selection_router,
    user_router,
)


def _walk_dependencies(dependant: Dependant):
    yield dependant
    for dependency in dependant.dependencies:
        yield from _walk_dependencies(dependency)


def _sample_value(metric, sample_name: str, labels: dict[str, str]) -> float:
    for collected_metric in metric.collect():
        for sample in collected_metric.samples:
            if sample.name == sample_name and sample.labels == labels:
                return float(sample.value)
    return 0.0


def test_all_request_db_dependencies_are_function_scoped():
    violations: list[str] = []

    for router in ROUTERS:
        for route in router.routes:
            if not isinstance(route, APIRoute):
                continue
            violations.extend(
                f"{','.join(sorted(route.methods or []))} {route.path}: scope={dependency.scope!r}"
                for dependency in _walk_dependencies(route.dependant)
                if dependency.call is get_db and dependency.scope != "function"
            )

    assert violations == []


@pytest.mark.asyncio
async def test_function_scoped_dependency_closes_before_streaming_starts():
    events: list[str] = []
    stream_app = FastAPI()

    async def resource():
        events.append("resource-enter")
        try:
            yield object()
        finally:
            events.append("resource-exit")

    async def chunks():
        events.append("stream-start")
        yield b"chunk"
        events.append("stream-end")

    @stream_app.get("/")
    async def stream_route(_resource=Depends(resource, scope="function")):
        events.append("handler-return")
        return StreamingResponse(chunks())

    receive_forever = asyncio.Event()
    sent_messages: list[dict] = []

    async def receive():
        await receive_forever.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict):
        sent_messages.append(message)

    await stream_app(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/",
            "raw_path": b"/",
            "query_string": b"",
            "root_path": "",
            "headers": [],
            "client": ("127.0.0.1", 1234),
            "server": ("testserver", 80),
        },
        receive,
        send,
    )

    assert events == ["resource-enter", "handler-return", "resource-exit", "stream-start", "stream-end"]
    assert any(message["type"] == "http.response.body" and message.get("body") == b"chunk" for message in sent_messages)


def test_connection_pool_instrumentation_tracks_real_checkout_duration():
    pool_name = "test-lifecycle"
    labels = {"pool": pool_name}
    checked_out_before = _sample_value(DB_CONNECTIONS_CHECKED_OUT, "viewport_db_connections_checked_out", labels)
    duration_count_before = _sample_value(DB_CONNECTION_CHECKOUT_DURATION_SECONDS, "viewport_db_connection_checkout_duration_seconds_count", labels)
    engine = create_engine("sqlite://")
    try:
        instrument_connection_pool(engine, pool_name=pool_name, long_checkout_seconds=0.0)

        with patch("viewport.db_metrics.logger.warning") as warning, engine.connect() as connection:
            assert _sample_value(DB_CONNECTIONS_CHECKED_OUT, "viewport_db_connections_checked_out", labels) == checked_out_before + 1
            connection.execute(text("SELECT 1"))

        assert _sample_value(DB_CONNECTIONS_CHECKED_OUT, "viewport_db_connections_checked_out", labels) == checked_out_before
        assert _sample_value(DB_CONNECTION_CHECKOUT_DURATION_SECONDS, "viewport_db_connection_checkout_duration_seconds_count", labels) == duration_count_before + 1
        warning.assert_called_once()
        message, duration, logged_pool_name = warning.call_args.args
        assert message == "Long-lived database connection checkout: %.3fs (pool=%s)"
        assert duration >= 0.0
        assert logged_pool_name == pool_name
    finally:
        engine.dispose()


@pytest.mark.parametrize("target", ["owner_all", "owner_selected", "public_gallery", "public_project", "public_project_child"])
def test_zip_requests_release_postgres_before_awaiting_redis(
    target: str, authenticated_client: TestClient, db_session: AsyncSession, async_engine: AsyncEngine, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = authenticated_client
    portal = client.portal
    assert portal is not None
    private = target.startswith("owner_")
    selected = target == "owner_selected"
    project_id = None
    if target.startswith("public_project"):
        project = client.post("/projects", json={"name": "ZIP lifecycle"})
        assert project.status_code == 201
        project_id = project.json()["id"]
        gallery = client.post(f"/projects/{project_id}/galleries", json={"name": "Delivery", "project_visibility": "listed"})
    else:
        gallery = client.post("/galleries", json={})
    assert gallery.status_code == 201
    gallery_id = gallery.json()["id"]
    photo_id = uuid4()

    async def seed_photo() -> None:
        db_session.add(
            Photo(id=photo_id, gallery_id=UUID(gallery_id), display_name="delivery.jpg", object_key="delivery.jpg", thumbnail_object_key="", file_size=3, status=PhotoUploadStatus.SUCCESSFUL)
        )
        await db_session.commit()

    portal.call(seed_photo)
    if private:
        path = f"/galleries/{gallery_id}/download/{'selected' if selected else 'all'}"
        public_headers = {}
    else:
        password = "delivery-password"
        share = client.post(f"/projects/{project_id}/share-links" if project_id else f"/galleries/{gallery_id}/share-links", json={"password": password})
        assert share.status_code == 201
        child = f"/galleries/{gallery_id}" if target == "public_project_child" else ""
        path = f"/s/{share.json()['id']}{child}/download/all"
        public_headers = {SHARE_PASSWORD_HEADER: password}

    # The suite's session override reuses one session across setup requests.
    portal.call(db_session.rollback)

    redis = get_redis_service()
    assert redis is not None
    original_auth_rate = redis.fixed_window_increment
    original_rate = redis.zip_admission_fixed_window
    original_transition = redis.zip_admission_transition
    gates: list[str] = []
    pool = async_engine.sync_engine.pool
    checkouts: list[bool] = []
    auth_rates = []

    def checked_out(*_args) -> None:
        checkouts.append(True)

    def assert_released() -> None:
        assert not db_session.in_transaction()
        assert pool.checkedout() == 0

    async def auth_rate(key, *args, **kwargs):
        assert_released()
        assert checkouts
        auth_rates.append(key)
        return await original_auth_rate(f"{key}:zip-lifecycle:{gallery_id}", *args, **kwargs)

    async def rate(key, *args, **kwargs):
        assert_released()
        assert bool(checkouts) is private
        gates.append(key.split(":")[-2])
        return await original_rate(key, *args, **kwargs)

    async def transition(keys, operation, *args, **kwargs):
        assert_released()
        assert checkouts
        gates.append(operation)
        return await original_transition(keys, operation, *args, **kwargs)

    def preflight(**params):
        if selected:
            return client.post(f"{path}/estimate", params=params, json={"photo_ids": [str(photo_id)]})
        if private:
            return client.get(f"{path}/estimate", params=params)
        return client.head(path, params=params, headers=public_headers)

    def download(*, bearer: bool = False, **params):
        if private:
            if bearer:
                return client.post(path, params=params, json={"photo_ids": [str(photo_id)]} if selected else None)
            token = client.headers["Authorization"].split()[1]
            data = {"access_token": token}
            if selected:
                data["photo_ids"] = str(photo_id)
            return client.post(path, params=params, data=data, headers={"Authorization": ""})
        return client.get(path, params=params, headers=public_headers)

    def expect(response, status: int, *expected_gates: str) -> None:
        assert response.status_code == status, response.text
        assert gates == list(expected_gates)
        assert bool(auth_rates) is (not private)
        assert_released()
        gates.clear()
        auth_rates.clear()
        checkouts.clear()

    # A gate observes both the request session and the actual SQLAlchemy pool.
    event.listen(pool, "checkout", checked_out)
    try:
        monkeypatch.setattr(redis, "fixed_window_increment", auth_rate)
        monkeypatch.setattr(redis, "zip_admission_fixed_window", rate)
        monkeypatch.setattr(redis, "zip_admission_transition", transition)
        ready = 200 if private else 204
        ticket = str(uuid4())
        expect(preflight(), ready, "preflight")
        expect(preflight(zip_wait_id=ticket), ready, "preflight", "preflight")
        expect(preflight(zip_wait_id=ticket, zip_cancel="true"), 204, "cancel", "cancel")
        ticket = str(uuid4())
        expect(preflight(zip_wait_id=ticket), ready, "preflight", "preflight")
        with mock_zip_s3(b"zip"):
            expect(download(zip_wait_id=ticket), 200, "ticket_attempt", "acquire", "release")
            expect(download(bearer=True), 200, "download", "acquire", "release")

        # Fail after real SQL starts, but before the normal commit. The permit's
        # release must not run with the failed preparation transaction checked out.
        async def fail_with_open_transaction(self, *_args, **_kwargs):
            await self.db.execute(text("SELECT 1"))
            assert pool.checkedout() == 1
            raise HTTPException(409, "Preparation failed")

        with monkeypatch.context() as failure:
            owner = DownloadRepository if private else ShareLinkRepository
            failure.setattr(owner, "entries" if private else "record_zip_download", fail_with_open_transaction)
            expect(download(), 409, "download", "acquire", "release")

        with mock_zip_s3(b"zip"):
            expect(download(), 200, "download", "acquire", "release")

        if private:

            async def revoke_token() -> None:
                await db_session.execute(update(User).where(User.id == UUID(gallery.json()["owner_id"])).values(password_hash="revoked"))
                await db_session.commit()

            portal.call(revoke_token)
            checkouts.clear()
            revoked = download()
            assert revoked.json()["detail"] == "Token revoked"
            expect(revoked, 401)
            query_only = client.post(
                path,
                params={"access_token": "not-an-accepted-token-source"},
                data={"photo_ids": str(photo_id)} if selected else {},
                headers={"Authorization": ""},
            )
            assert query_only.json()["detail"] == "Not authenticated"
            assert not checkouts
            expect(query_only, 401)
            if selected:
                malformed = client.post(path, content=b'{"photo_ids":', headers={"Content-Type": "application/json"})
                assert not checkouts
                expect(malformed, 422)
                malformed_estimate = client.post(f"{path}/estimate", json={"photo_ids": []})
                assert not checkouts
                expect(malformed_estimate, 422)
    finally:
        event.remove(pool, "checkout", checked_out)
