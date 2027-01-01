import asyncio
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
import requests
from fastapi.testclient import TestClient
from httpx2 import ASGITransport, AsyncClient
from sqlalchemy import Engine, select, text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker
from sqlalchemy.orm import Session

from tests.helpers import _build_valid_image_upload, create_test_thumbnail_from_path, upload_photo_via_presigned
from viewport import background_tasks
from viewport.background_tasks import cleanup_deleted_accounts_task, create_thumbnails_batch_task, delete_gallery_data_task
from viewport.models import AccountCleanup, Gallery, Photo, Project, User
from viewport.models.db import get_db
from viewport.models.gallery import PhotoUploadIntent
from viewport.s3_utils import get_s3_client, get_s3_settings
from viewport.services.upload_dispatch import recover_upload_dispatch_task

pytestmark = pytest.mark.requires_s3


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
