import asyncio
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from threading import Event
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
import requests
from fastapi.testclient import TestClient
from httpx2 import ASGITransport, AsyncClient
from sqlalchemy import Engine, event, select, text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlalchemy.orm import Session

from tests.helpers import _build_valid_image_upload, create_test_thumbnail_from_path, upload_photo_via_presigned
from viewport import background_tasks
from viewport.background_tasks import cleanup_deleted_accounts_task, create_thumbnails_batch_task, delete_gallery_data_task
from viewport.dependencies import get_redis
from viewport.models import AccountCleanup, Gallery, Photo, Project, User
from viewport.models.db import get_db
from viewport.models.gallery import PhotoUploadIntent, PhotoUploadStatus
from viewport.repositories.gallery_repository import GalleryRepository
from viewport.repositories.project_repository import ProjectRepository
from viewport.s3_utils import get_s3_client, get_s3_settings
from viewport.services.account_deletion import delete_account, lock_account_for_deletion
from viewport.services.upload_dispatch import _acknowledge_uploads, _claim_uploads, recover_upload_dispatch_task
from viewport.task_utils import BatchTaskResult

pytestmark = pytest.mark.requires_s3


@contextmanager
def observe_sql(engine, callback):
    bind = engine.sync_engine if isinstance(engine, AsyncEngine) else engine
    event.listen(bind, "before_cursor_execute", callback)
    try:
        yield
    finally:
        event.remove(bind, "before_cursor_execute", callback)


def _quota(engine: Engine) -> tuple[int, int]:
    with Session(engine) as db:
        row = db.execute(select(User.storage_used, User.storage_reserved)).one()
        return row.storage_used, row.storage_reserved


def _presign(client: TestClient, gallery: str, name: str, size: int) -> dict:
    file = {"filename": name, "file_size": size, "content_type": "image/jpeg", "client_upload_id": str(uuid4())}
    response = client.post(f"/galleries/{gallery}/photos/batch-presigned", json={"files": [file]})
    assert response.status_code == 200
    return response.json()["items"][0]


def _put(item: dict, body: bytes) -> None:
    signed = item["presigned_data"]
    assert requests.put(signed["url"], headers=signed["headers"], data=body, timeout=5).status_code in {200, 204}


def _confirm(client: TestClient, gallery: str, item: dict) -> None:
    response = client.post(f"/galleries/{gallery}/photos/batch-confirm", json={"items": [{"photo_id": item["photo_id"]}]})
    assert response.status_code == 200 and response.json()["confirmed_count"] == 1


def _keys(gallery: str) -> set[str]:
    result = get_s3_client().list_objects_v2(Bucket=get_s3_settings().bucket, Prefix=f"{gallery}/")
    return {obj["Key"] for obj in result.get("Contents", [])}


@pytest.mark.parametrize("whole_project", [False, True])
def test_delete_recovers_after_broker_outage_and_sweeps_late_puts(
    authenticated_client: TestClient, sharelink_data: tuple[str, str], sync_engine: Engine, monkeypatch: pytest.MonkeyPatch, whole_project: bool
) -> None:
    client = authenticated_client
    share, gallery = sharelink_data
    project = client.get(f"/galleries/{gallery}").json()["project_id"]
    sibling = client.post(f"/projects/{project}/galleries", json={"name": "Other", "project_visibility": "direct_only"}).json()["id"]
    control = client.post("/galleries", json={"name": "Keep"}).json()["id"]
    ready = upload_photo_via_presigned(client, gallery, b"ready", "ready.jpg")
    assert client.patch(f"/projects/{project}", json={"cover_photo_id": ready}).status_code == 200
    upload_photo_via_presigned(client, control, b"unrelated", "keep.jpg")
    _presign(client, control, "keep-pending.jpg", 17)
    control_keys = _keys(control)
    keep_used, keep_reserved = _quota(sync_engine)
    with Session(sync_engine) as db:
        keep_used -= db.get_one(Photo, UUID(ready)).file_size
    assert keep_used > 0 and keep_reserved == 17 and len(control_keys) == 2

    body, _ = _build_valid_image_upload("queued.jpg", b"queued")
    queued = _presign(client, gallery, "queued.jpg", len(body))
    _put(queued, body)
    _confirm(client, gallery, queued)
    pending = _presign(client, gallery, "late.jpg", len(body))
    sibling_ready = upload_photo_via_presigned(client, sibling, b"sibling", "other.jpg")
    sibling_keys = _keys(sibling)
    if not whole_project:
        with Session(sync_engine) as db:
            keep_used += db.get_one(Photo, UUID(sibling_ready)).file_size
    before = _quota(sync_engine)
    assert before[0] > keep_used and before[1] == keep_reserved + len(body)
    doomed = [gallery, sibling] if whole_project else [gallery]
    endpoint = f"/projects/{project}" if whole_project else f"/galleries/{gallery}"
    attempted = []

    def broker_down(target: str) -> None:
        attempted.append(target)
        raise ConnectionError("broker offline")

    monkeypatch.setattr(delete_gallery_data_task, "delay", broker_down)
    assert client.delete(endpoint).status_code == 204
    assert attempted[0] in doomed
    assert client.delete(endpoint).status_code == 404
    assert client.get(f"/s/{share}").status_code == 404
    assert client.get(f"/projects/{project}").status_code == (404 if whole_project else 200)
    for target in doomed:
        assert client.get(f"/galleries/{target}").status_code == 404
    assert client.post(f"/galleries/{gallery}/photos/batch-confirm", json={"items": [{"photo_id": pending["photo_id"]}]}).status_code == 403
    assert _quota(sync_engine) == before
    assert recover_upload_dispatch_task.run() == 0
    with Session(sync_engine) as db:
        assert set(db.scalars(select(AccountCleanup.gallery_id))) == {UUID(target) for target in doomed}
        photo = db.get_one(Photo, UUID(queued["photo_id"]))
        assert photo.upload_dispatch_at is not None
        payload = [{"photo_id": queued["photo_id"], "object_key": photo.object_key}]
    assert create_thumbnails_batch_task.run(payload)["skipped"] == 1

    assert cleanup_deleted_accounts_task.run() == len(doomed)
    assert _quota(sync_engine) == (keep_used, keep_reserved)
    with Session(sync_engine) as db:
        for target in doomed:
            assert db.get(Gallery, UUID(target)) is None
            assert db.scalar(select(Photo.id).where(Photo.gallery_id == UUID(target))) is None
            assert db.scalar(select(PhotoUploadIntent.gallery_id).where(PhotoUploadIntent.gallery_id == UUID(target))) is None
            job = db.get_one(AccountCleanup, UUID(target))
            assert job.final_pass and job.due_at > datetime.now(UTC) + timedelta(hours=23)
        assert db.get_one(Project, UUID(project)).cover_photo_id is None
    assert all(not _keys(target) for target in doomed)
    _put(pending, body)
    assert len(_keys(gallery)) == 1
    assert create_thumbnails_batch_task.run(payload)["skipped"] == 1
    delete_gallery_data_task.run(gallery)  # Redelivery must not consume the deferred sweep.
    assert cleanup_deleted_accounts_task.run() == 0
    assert _keys(gallery)
    with sync_engine.begin() as conn:
        conn.execute(update(AccountCleanup).values(due_at=datetime.now(UTC) - timedelta(seconds=1)))
    assert cleanup_deleted_accounts_task.run() == len(doomed)
    assert all(not _keys(target) for target in doomed)
    assert _quota(sync_engine) == (keep_used, keep_reserved)
    assert _keys(control) == control_keys
    if not whole_project:
        assert _keys(sibling) == sibling_keys
    with Session(sync_engine) as db:
        assert db.scalar(select(AccountCleanup)) is None


def test_late_thumbnail_after_gallery_purge_cannot_publish(authenticated_client: TestClient, gallery_id_fixture: str, sync_engine: Engine, monkeypatch: pytest.MonkeyPatch) -> None:
    client = authenticated_client
    gallery = gallery_id_fixture
    body, _ = _build_valid_image_upload("late.jpg", b"late")
    item = _presign(client, gallery, "late.jpg", len(body))
    _put(item, body)
    _confirm(client, gallery, item)
    with Session(sync_engine) as db:
        photo = db.get_one(Photo, UUID(item["photo_id"]))
        payload = [{"photo_id": item["photo_id"], "object_key": photo.object_key}]
    s3 = get_s3_client()
    put = s3.put_object

    def delete_during_put(**kwargs: object) -> object:
        assert client.delete(f"/galleries/{gallery}").status_code == 204
        assert not _keys(gallery)
        return put(**kwargs)

    monkeypatch.setattr(s3, "put_object", delete_during_put)
    monkeypatch.setattr(background_tasks, "create_thumbnail_from_path", create_test_thumbnail_from_path)
    assert create_thumbnails_batch_task.run(payload)["skipped"] == 1
    assert not _keys(gallery)
    assert _quota(sync_engine) == (0, 0)
    assert client.get(f"/galleries/{gallery}").status_code == 404
    with Session(sync_engine) as db:
        assert db.get(Photo, UUID(item["photo_id"])) is None


def test_account_delete_during_gallery_cleanup_preserves_deferred_sweep(
    authenticated_client: TestClient, gallery_id_fixture: str, test_user_data: dict[str, str], sync_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    gallery = gallery_id_fixture
    item = _presign(authenticated_client, gallery, "late.jpg", 4)
    purge = background_tasks._delete_gallery_objects

    def delete_owner(target: str, *, abort_uploads: bool) -> int:
        assert authenticated_client.post("/me/delete", json=test_user_data).status_code == 204
        return purge(target, abort_uploads=abort_uploads)

    monkeypatch.setattr(delete_gallery_data_task, "delay", lambda target: None)
    assert authenticated_client.delete(f"/galleries/{gallery}").status_code == 204
    with monkeypatch.context() as patch:
        patch.setattr(background_tasks, "_delete_gallery_objects", delete_owner)
        assert cleanup_deleted_accounts_task.run() == 1
    with Session(sync_engine) as db:
        assert db.scalar(select(User)) is None
        assert db.get_one(AccountCleanup, UUID(gallery)).final_pass
    _put(item, b"late")
    with sync_engine.begin() as conn:
        conn.execute(update(AccountCleanup).values(due_at=datetime.now(UTC) - timedelta(seconds=1)))
    assert cleanup_deleted_accounts_task.run() == 1
    assert not _keys(gallery)


@pytest.mark.asyncio
async def test_simultaneous_gallery_and_project_delete_releases_only_their_bytes(
    authenticated_client: TestClient, auth_token: str, gallery_id_fixture: str, async_engine: AsyncEngine, sync_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    gallery = gallery_id_fixture
    project = authenticated_client.get(f"/galleries/{gallery}").json()["project_id"]
    control = authenticated_client.post("/galleries", json={"name": "Control"}).json()["id"]
    _presign(authenticated_client, control, "keep.jpg", 12)
    _presign(authenticated_client, gallery, "doomed.jpg", 33)
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)
    barrier = asyncio.Barrier(2)

    async def request_session():
        async with sessions() as db:
            await barrier.wait()
            yield db

    monkeypatch.setitem(authenticated_client.app.dependency_overrides, get_db, request_session)
    monkeypatch.setattr(delete_gallery_data_task, "delay", lambda target: None)
    transport = ASGITransport(app=authenticated_client.app)
    async with AsyncClient(transport=transport, base_url="http://testserver", headers={"Authorization": f"Bearer {auth_token}"}) as client:
        first, second = await asyncio.wait_for(asyncio.gather(client.delete(f"/galleries/{gallery}"), client.delete(f"/projects/{project}")), 5)
    assert first.status_code in (204, 404) and second.status_code == 204
    assert cleanup_deleted_accounts_task.run() == 1
    delete_gallery_data_task.run(gallery)
    assert _quota(sync_engine) == (0, 12)
    with Session(sync_engine) as db:
        assert db.get(Gallery, UUID(gallery)) is None
        assert db.get_one(Project, UUID(project)).is_deleted
        assert db.get_one(Gallery, UUID(control)).is_deleted is False


@pytest.fixture
def independent_requests(authenticated_client, async_engine, monkeypatch):
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)

    async def request_session():
        async with sessions() as db:
            await db.execute(text("SET lock_timeout = '3s'"))
            await db.commit()
            yield db

    monkeypatch.setattr("viewport.api.user.get_auth_rate_limiter", lambda: AsyncMock())
    monkeypatch.setitem(authenticated_client.app.dependency_overrides, get_db, request_session)
    return AsyncClient(transport=ASGITransport(app=authenticated_client.app), base_url="http://testserver", headers=dict(authenticated_client.headers))


@pytest.mark.asyncio
async def test_presign_reservation_and_account_delete_do_not_deadlock(independent_requests, gallery_id_fixture, test_user_data, monkeypatch, async_engine, sync_engine):
    gallery = gallery_id_fixture
    holding_gallery = asyncio.Event()
    deletion_started = asyncio.Event()
    lock = GalleryRepository.lock_upload_gallery

    async def pause_after_gallery_lock(repo, gallery_id, owner_id):
        assert await lock(repo, gallery_id, owner_id)
        holding_gallery.set()
        await deletion_started.wait()
        return True

    def observe_delete(conn, cursor, statement, parameters, context, executemany):
        if "FOR UPDATE" in statement and ("SELECT count(*)" in statement or "FROM users" in statement):
            deletion_started.set()

    monkeypatch.setattr(GalleryRepository, "lock_upload_gallery", pause_after_gallery_lock)
    async with independent_requests as client:
        upload = asyncio.create_task(client.post(f"/galleries/{gallery}/photos/batch-presigned", json={"files": [{"filename": "race.jpg", "file_size": 32, "content_type": "image/jpeg"}]}))
        try:
            await asyncio.wait_for(holding_gallery.wait(), 5)
            with observe_sql(async_engine, observe_delete):
                deleted = await asyncio.wait_for(client.post("/me/delete", json=test_user_data), 5)
        finally:
            deletion_started.set()
            signed = await asyncio.wait_for(upload, 5)
    assert signed.status_code == 200 and signed.json()["items"][0]["success"]
    assert deleted.status_code == 204
    with Session(sync_engine) as db:
        assert db.get(AccountCleanup, UUID(gallery)) is not None
        assert db.scalar(select(Photo.id)) is None


@pytest.mark.asyncio
async def test_photo_storage_delete_overlaps_account_cascade(independent_requests, authenticated_client, gallery_id_fixture, test_user_data, sync_engine, async_engine, monkeypatch):
    gallery = gallery_id_fixture
    file = {"filename": "race.jpg", "file_size": 32, "content_type": "image/jpeg", "client_upload_id": str(uuid4())}
    endpoint = f"/galleries/{gallery}/photos"
    item = authenticated_client.post(f"{endpoint}/batch-presigned", json={"files": [file]}).json()["items"][0]
    _put(item, b"x" * 32)
    owner = authenticated_client.get("/me").json()["id"]
    finalizing = asyncio.Event()
    resume = Event()
    quota_lock = asyncio.Event()
    account_started = Event()
    loop = asyncio.get_running_loop()
    finish = background_tasks._finish_media_cleanup

    def pause_after_storage(*args, **kwargs):
        loop.call_soon_threadsafe(finalizing.set)
        assert resume.wait(5)
        return finish(*args, **kwargs)

    def observe_worker(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("UPDATE users"):
            loop.call_soon_threadsafe(quota_lock.set)
            assert account_started.wait(5)

    def observe_account(conn, cursor, statement, parameters, context, executemany):
        if "FOR UPDATE" in statement and ("SELECT count(*)" in statement or "FROM users" in statement):
            account_started.set()

    @contextmanager
    def worker_session():
        with Session(sync_engine) as db, db.begin():
            db.execute(text("SET LOCAL lock_timeout = '3s'"))
            yield db

    monkeypatch.setattr(background_tasks, "task_db_session", worker_session)
    monkeypatch.setattr(background_tasks, "_finish_media_cleanup", pause_after_storage)
    async with independent_requests as client:
        worker = asyncio.create_task(asyncio.to_thread(background_tasks._delete_photo_data_impl, item["photo_id"], gallery, owner))
        try:
            await asyncio.wait_for(finalizing.wait(), 5)
            assert not _keys(gallery)
            replay = await client.post(f"{endpoint}/batch-presigned", json={"files": [file]})
            assert replay.status_code == 200 and not replay.json()["items"][0]["success"]
            confirmation = await client.post(f"{endpoint}/batch-confirm", json={"items": [{"photo_id": item["photo_id"]}]})
            assert confirmation.status_code == 200 and confirmation.json()["confirmed_count"] == 0
            with observe_sql(sync_engine, observe_worker):
                resume.set()
                await asyncio.wait_for(quota_lock.wait(), 5)
                with observe_sql(async_engine, observe_account):
                    deleted = await asyncio.wait_for(client.post("/me/delete", json=test_user_data), 5)
        finally:
            resume.set()
            account_started.set()
            await asyncio.wait_for(worker, 5)
    assert deleted.status_code == 204
    with Session(sync_engine) as db:
        assert db.get(AccountCleanup, UUID(gallery)) is not None
        assert db.get(User, UUID(owner)) is None
        assert db.get(Photo, UUID(item["photo_id"])) is None


@pytest.mark.asyncio
async def test_create_gallery_and_reorder_projects_do_not_deadlock(independent_requests, authenticated_client, monkeypatch, async_engine, sync_engine):
    projects = [authenticated_client.post("/projects", json={"name": name}).json()["id"] for name in ("One", "Two")]
    project_held = asyncio.Event()
    reorder_started = asyncio.Event()
    members = GalleryRepository._get_project_galleries_for_update

    async def pause_creation(repo, project_id, owner_id):
        rows = await members(repo, project_id, owner_id)
        project_held.set()
        await reorder_started.wait()
        return rows

    def observe_reorder(conn, cursor, statement, parameters, context, executemany):
        if "FOR UPDATE" in statement and ("FROM projects" in statement or "FROM users" in statement):
            reorder_started.set()

    monkeypatch.setattr(GalleryRepository, "_get_project_galleries_for_update", pause_creation)
    async with independent_requests as client:
        creation = asyncio.create_task(client.post("/galleries", json={"name": "Concurrent", "project_id": projects[0]}))
        try:
            await asyncio.wait_for(project_held.wait(), 5)
            with observe_sql(async_engine, observe_reorder):
                reordered = await asyncio.wait_for(client.patch("/projects/reorder", json={"project_ids": projects}), 5)
        finally:
            reorder_started.set()
            created = await asyncio.wait_for(creation, 5)
        assert reordered.status_code == 204
        assert created.status_code == 201 and created.json()["project_id"] == projects[0]
    with Session(sync_engine) as db:
        assert [str(project_id) for project_id in db.scalars(select(Project.id).order_by(Project.manual_order))] == projects


@pytest.mark.asyncio
async def test_create_project_gallery_retries_after_concurrent_membership_insert(independent_requests, authenticated_client, async_engine, sync_engine):
    project_id = UUID(authenticated_client.post("/projects", json={"name": "Named project"}).json()["id"])
    owner_id = UUID(authenticated_client.get("/me").json()["id"])
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)
    locking_project = asyncio.Event()

    def observe_membership(conn, cursor, statement, parameters, context, executemany):
        if "FROM projects" in statement and "FOR UPDATE" in statement:
            locking_project.set()

    async with independent_requests as client, sessions() as db:
        await db.execute(select(Project.id).where(Project.id == project_id).with_for_update())
        with observe_sql(async_engine, observe_membership):
            request = asyncio.create_task(client.post(f"/projects/{project_id}/galleries", json={"name": "Requested"}))
            try:
                await asyncio.wait_for(locking_project.wait(), 5)
                db.add(Gallery(owner_id=owner_id, project_id=project_id, name="Concurrent"))
                await db.commit()
            finally:
                await db.rollback()
                created = await asyncio.wait_for(request, 5)

    assert created.status_code == 201 and created.json()["project_name"] == "Named project"
    with Session(sync_engine) as db:
        rows = db.execute(select(Gallery.id, Gallery.name, Gallery.project_position).where(Gallery.project_id == project_id).order_by(Gallery.project_position)).all()
    assert [(name, position) for _, name, position in rows] == [("Concurrent", 0), ("Requested", 1)]
    assert str(rows[1].id) == created.json()["id"]


@pytest.mark.asyncio
async def test_project_cover_waits_for_account_delete_without_lock_inversion(independent_requests, authenticated_client, gallery_id_fixture, async_engine, sync_engine):
    gallery_id = UUID(gallery_id_fixture)
    photo_id = uuid4()
    owner_id = UUID(authenticated_client.get("/me").json()["id"])
    with Session(sync_engine) as db, db.begin():
        project_id = db.get_one(Gallery, gallery_id).project_id
        db.add(Photo(id=photo_id, gallery_id=gallery_id, object_key="cover.jpg", thumbnail_object_key="cover.avif", file_size=1, status=PhotoUploadStatus.SUCCESSFUL))
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)
    cover_write = asyncio.Event()

    def observe_cover(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("UPDATE projects") or ("FOR SHARE" in statement and "FROM galleries" in statement):
            cover_write.set()

    async with independent_requests as client, sessions() as db:
        await db.execute(text("SET LOCAL lock_timeout = '3s'"))
        await db.execute(select(Gallery.id).where(Gallery.id == gallery_id).with_for_update())
        await db.execute(select(Photo.id).where(Photo.id == photo_id).with_for_update())
        with observe_sql(async_engine, observe_cover):
            request = asyncio.create_task(client.patch(f"/projects/{project_id}", json={"cover_photo_id": str(photo_id)}))
            try:
                await asyncio.wait_for(cover_write.wait(), 5)
                await lock_account_for_deletion(db, owner_id)
                await delete_account(db, owner_id)
                await db.commit()
            finally:
                await db.rollback()
                result = await asyncio.wait_for(request, 5)

    assert result.status_code == 404
    with Session(sync_engine) as db:
        assert db.get(User, owner_id) is None
        assert db.get(Project, project_id) is None
        assert db.get(Photo, photo_id) is None


@pytest.mark.asyncio
async def test_project_cover_returns_committed_response_after_concurrent_account_delete(
    independent_requests, authenticated_client, gallery_id_fixture, async_engine, sync_engine, test_user_data, monkeypatch
):
    gallery_id = UUID(gallery_id_fixture)
    photo_id = uuid4()
    with Session(sync_engine) as db, db.begin():
        project_id = db.get_one(Gallery, gallery_id).project_id
        db.add(Photo(id=photo_id, gallery_id=gallery_id, object_key="cover.jpg", thumbnail_object_key="cover.avif", file_size=1, status=PhotoUploadStatus.SUCCESSFUL))

    cover_committing = asyncio.Event()
    deletion_locking = asyncio.Event()
    deletion_finished = asyncio.Event()
    update_task = None
    commit = AsyncSession.commit

    def observe_delete(conn, cursor, statement, parameters, context, executemany):
        if "FOR UPDATE" in statement and "FROM galleries" in statement:
            deletion_locking.set()

    async def pause_cover_commit(db):
        if asyncio.current_task() is update_task and any(isinstance(row, Project) for row in db.dirty):
            cover_committing.set()
            await asyncio.wait_for(deletion_locking.wait(), 5)
            await commit(db)
            await asyncio.wait_for(deletion_finished.wait(), 5)
        else:
            await commit(db)

    async def no_redis():
        return None

    monkeypatch.setattr(AsyncSession, "commit", pause_cover_commit)
    monkeypatch.setitem(authenticated_client.app.dependency_overrides, get_redis, no_redis)
    async with independent_requests as client:
        update_task = asyncio.create_task(client.patch(f"/projects/{project_id}", json={"cover_photo_id": str(photo_id)}))
        try:
            await asyncio.wait_for(cover_committing.wait(), 5)
            with observe_sql(async_engine, observe_delete):
                deleted = await asyncio.wait_for(client.post("/me/delete", json=test_user_data), 5)
        finally:
            deletion_finished.set()
            updated = await asyncio.wait_for(update_task, 5)

    assert deleted.status_code == 204
    assert updated.status_code == 200 and updated.json()["cover_photo_id"] == str(photo_id)
    assert updated.json()["gallery_count"] == 0


@pytest.mark.asyncio
async def test_project_delete_and_detach_gallery_do_not_deadlock(independent_requests, authenticated_client, async_engine):
    project = UUID(authenticated_client.post("/projects", json={"name": "Original"}).json()["id"])
    owner = UUID(authenticated_client.get("/me").json()["id"])
    first = UUID(authenticated_client.post("/galleries", json={"name": "First", "project_id": str(project)}).json()["id"])
    second = UUID(authenticated_client.post("/galleries", json={"name": "Second", "project_id": str(project)}).json()["id"])
    first, moving = sorted([first, second])
    sessions = async_sessionmaker(async_engine, expire_on_commit=False)
    move_locking_members = asyncio.Event()

    def observe_detach(conn, cursor, statement, parameters, context, executemany):
        if "FROM galleries" in statement and "FOR UPDATE" in statement and "ORDER BY" in statement:
            move_locking_members.set()

    async with independent_requests as client, sessions() as db:
        await db.execute(text("SET LOCAL lock_timeout = '3s'"))
        await db.execute(select(Gallery.id).where(Gallery.id == first).with_for_update())
        with observe_sql(async_engine, observe_detach):
            move = asyncio.create_task(client.patch(f"/galleries/{moving}", json={"project_id": None}))
            try:
                await asyncio.wait_for(move_locking_members.wait(), 5)
            finally:
                # Release the first gallery even if deletion raises, so the
                # other request cannot outlive the test.
                try:
                    deleted = await asyncio.wait_for(ProjectRepository(db).delete_project(project, owner), 5)
                finally:
                    await db.rollback()
                    moved = await asyncio.wait_for(move, 5)
        assert set(deleted or ()) == {first, moving}
        assert moved.status_code == 404
        assert (await client.get(f"/galleries/{moving}")).status_code == 404


@pytest.mark.asyncio
async def test_thumbnail_results_and_broker_ack_do_not_deadlock(authenticated_client, gallery_id_fixture, sync_engine, monkeypatch):
    owner = UUID(authenticated_client.get("/me").json()["id"])
    other = UUID(authenticated_client.post("/galleries", json={"name": "Other"}).json()["id"])
    gallery_ids = sorted([UUID(gallery_id_fixture), other])
    photo_ids = sorted([uuid4(), uuid4()])
    results = BatchTaskResult(2)
    now = datetime.now(UTC).replace(tzinfo=None)
    with Session(sync_engine) as db:
        for gallery_id, photo_id in zip(gallery_ids, reversed(photo_ids), strict=True):
            key = f"{gallery_id}/{photo_id}.jpg"
            db.add(Photo(id=photo_id, gallery_id=gallery_id, object_key=key, thumbnail_object_key=key, file_size=8, status=PhotoUploadStatus.PROCESSING, upload_dispatch_at=now))
            results.add_success(
                str(photo_id),
                gallery_id=str(gallery_id),
                expected_status=PhotoUploadStatus.PROCESSING,
                rotation_revision=0,
                delivery_object_key=key,
                thumbnail_object_key=f"{key}.avif",
                width=10,
                height=10,
            )
        db.get_one(User, owner).storage_used = 16
        db.commit()
        lease, work = _claim_uploads(db, photo_ids)
        db.commit()

    ack_holding_first = asyncio.Event()
    worker_locking_first = Event()
    loop = asyncio.get_running_loop()

    def ack():
        with Session(sync_engine) as db, db.begin():
            db.execute(text("SET LOCAL lock_timeout = '3s'"))
            db.execute(select(Photo.id).where(Photo.id == photo_ids[0]).with_for_update())
            loop.call_soon_threadsafe(ack_holding_first.set)
            assert worker_locking_first.wait(5)
            _acknowledge_uploads(db, lease, work, set(photo_ids))

    def observe_worker(conn, cursor, statement, parameters, context, executemany):
        if "FROM photos" in statement and "FOR UPDATE" in statement and photo_ids[0] in parameters.values():
            worker_locking_first.set()

    @contextmanager
    def worker_session():
        with Session(sync_engine) as db, db.begin():
            db.execute(text("SET LOCAL lock_timeout = '3s'"))
            yield db

    monkeypatch.setattr(background_tasks, "task_db_session", worker_session)
    acknowledging = asyncio.create_task(asyncio.to_thread(ack))
    try:
        await asyncio.wait_for(ack_holding_first.wait(), 5)
        with observe_sql(sync_engine, observe_worker):
            await asyncio.wait_for(asyncio.to_thread(background_tasks._batch_update_photo_results, results.results, results), 5)
    finally:
        worker_locking_first.set()
        await asyncio.wait_for(acknowledging, 5)
    assert results.successful == 2
    with Session(sync_engine) as db:
        photos = db.scalars(select(Photo).order_by(Photo.id)).all()
        assert [(photo.id, photo.status, photo.upload_dispatch_at) for photo in photos] == [(photo_id, PhotoUploadStatus.SUCCESSFUL, None) for photo_id in photo_ids]
    assert _quota(sync_engine) == (16, 0)


def test_cleanup_lease_loss_and_owner_contention_do_not_debit_twice(authenticated_client: TestClient, gallery_id_fixture: str, sync_engine: Engine, monkeypatch: pytest.MonkeyPatch) -> None:
    gallery = gallery_id_fixture
    _presign(authenticated_client, gallery, "pending.jpg", 65)
    monkeypatch.setattr(delete_gallery_data_task, "delay", lambda target: None)
    assert authenticated_client.delete(f"/galleries/{gallery}").status_code == 204

    def expired_lease(*args: object, **kwargs: object) -> int:
        # The claim must be committed before S3, with no DB lock held.
        with sync_engine.begin() as conn:
            conn.execute(text("SET LOCAL lock_timeout = '1s'"))
            conn.execute(update(AccountCleanup).values(due_at=datetime.now(UTC) - timedelta(seconds=1)))
        return 0

    with monkeypatch.context() as patch:
        patch.setattr(background_tasks, "_delete_gallery_objects", expired_lease)
        delete_gallery_data_task.run(gallery)
    assert _quota(sync_engine) == (0, 65)
    with sync_engine.begin() as conn:
        conn.execute(select(User.id).with_for_update())
        with pytest.raises(OperationalError):
            delete_gallery_data_task.run(gallery)
    assert _quota(sync_engine) == (0, 65)
    assert cleanup_deleted_accounts_task.run() == 1
    assert _quota(sync_engine) == (0, 0)
    with Session(sync_engine) as db:
        assert db.get(Gallery, UUID(gallery)) is None


def test_stale_delete_never_purges_a_live_gallery(authenticated_client: TestClient, gallery_id_fixture: str, sync_engine: Engine) -> None:
    gallery = gallery_id_fixture
    item = _presign(authenticated_client, gallery, "live.jpg", 4)
    _put(item, b"live")
    delete_gallery_data_task.run(gallery)
    assert len(_keys(gallery)) == 1
    assert _quota(sync_engine) == (0, 4)
    assert authenticated_client.get(f"/galleries/{gallery}").status_code == 200
