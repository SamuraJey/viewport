import re
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlalchemy.orm import Session, sessionmaker

from viewport import background_tasks
from viewport.admin import AdminAuth, ViewportAdmin, recovery
from viewport.admin.operations import GIB
from viewport.api.auth import hash_password
from viewport.models import AdminEvent, Gallery, Photo, Project, RefreshTokenSession, ShareLink, User
from viewport.models.gallery import PhotoUploadStatus as Status
from viewport.services.auth_rate_limiter import AuthRateLimiter
from viewport.services.redis_service import RedisService
from viewport.task_utils import BatchTaskResult


@pytest.fixture(scope="module")
def admin_hash():
    return hash_password("console-password")


@pytest.fixture
def console(async_engine, sync_engine, admin_hash, monkeypatch):
    # The session-scoped app client's Redis pool belongs to a different event loop.
    limiter = AuthRateLimiter(redis_service=RedisService(None, None, available=False))
    monkeypatch.setattr("viewport.admin.auth.get_auth_rate_limiter", lambda: limiter)
    app = FastAPI()
    auth = AdminAuth(secret_key="admin-only-integration-session-key")
    auth._session_maker = async_sessionmaker(async_engine, expire_on_commit=False)
    ViewportAdmin(app, async_engine, authentication_backend=auth)
    with Session(sync_engine, expire_on_commit=False) as db:
        admin = User(email="admin@example.org", is_admin=True, password_hash=admin_hash)
        owner = User(email="artist@example.org", display_name="<strong>Саша</strong>", password_hash="never-show-this-hash", storage_used=8 * GIB, storage_reserved=GIB)
        db.add_all([admin, owner])
        db.flush()
        project = Project(name="Свет у озера", owner_id=owner.id)
        db.add(project)
        db.flush()
        gallery = Gallery(owner_id=owner.id, project_id=project.id, project_visibility="direct_only", name="Плёнка")
        db.add(gallery)
        db.flush()
        photo = Photo(
            gallery_id=gallery.id,
            object_key="raw/image.jpg",
            thumbnail_object_key="thumb.avif",
            display_name="image.jpg",
            file_size=900,
            status=Status.SUCCESSFUL,
            publication_object_key="publication.jpg",
            publication_file_size=500,
        )
        link = ShareLink(scope_type="project", project_id=project.id, label="Печать", password_hash="secret-share-hash", expires_at=datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1))
        db.add_all([link, photo])
        db.commit()
    with TestClient(app, follow_redirects=False, client=("127.0.0.1", 12345)) as client:
        assert client.get("/admin/user/list").status_code == 302
        assert client.post(f"/admin/actions/role/{owner.id}").status_code == 302
        assert client.post(f"/admin/actions/delete-user/{owner.id}", data={"email": owner.email}).status_code == 302
        assert client.post("/admin/login", data={"username": admin.email, "password": "console-password"}).status_code == 302
        url = f"/admin/user/details/{owner.id}"
        page = client.get(url + "?quota=1")
        token = re.search('name="csrf" value="([^"]+)"', page.text)[1]
        yield SimpleNamespace(client=client, owner=owner, admin=admin, project=project, gallery=gallery, photo=photo, link=link, url=url, form={"csrf": token, "confirm": "yes"})


def test_admin_language_is_per_browser(console):
    client = console.client
    url = console.url + "?quota=1"
    assert 'lang="en"' in client.get("/admin/login").text
    assert "Save limit" in client.get(url).text
    client.cookies.set("viewport-admin-language", "ru", path="/admin")
    assert "Вход в панель управления" in client.get("/admin/login").text
    page = client.get(url).text
    assert '<html lang="ru">' in page and "Сохранить лимит" in page and "Пользователи" in page
    assert "Форма устарела" in client.post(f"/admin/actions/quota/{console.owner.id}").text
    client.cookies.set("viewport-admin-language", "unknown", path="/admin")
    assert "Save limit" in client.get(url).text
    assert "Form expired" in client.post(f"/admin/actions/quota/{console.owner.id}").text


def test_admin_scope_search_and_no_raw_crud(console):
    c = console.client
    for path, term in [
        ("", console.owner.email),
        ("?q=озера", console.project.name),
        ("user/list?q=Саша&filter=80", "&lt;strong&gt;"),
        ("project/list", console.project.name),
        ("gallery/list?filter=direct", console.gallery.name),
        ("photo/list", console.photo.display_name),
        (f"share-link/list?q=https://example.org/share/{console.link.id}?p=1", console.link.label),
        (f"project/details/{console.project.id}", console.gallery.name),
        (f"gallery/details/{console.gallery.id}", console.photo.display_name),
        (f"photo/details/{console.photo.id}", "publication.jpg"),
        (f"share-link/details/{console.link.id}", "Set"),
        ("issues/list", "Recent errors"),
        ("history/list", "Activity log"),
    ]:
        response = c.get("/admin/" + path)
        assert response.status_code == 200 and term in response.text, path
        assert "never-show-this-hash" not in response.text and "secret-share-hash" not in response.text and "<strong>Саша" not in response.text
    assert console.owner.email not in c.get("/admin/user/list?filter=95").text
    for kind, record in [("user", console.owner), ("project", console.project), ("gallery", console.gallery), ("photo", console.photo), ("share-link", console.link)]:
        assert c.delete(f"/admin/{kind}/delete?pks={record.id}").status_code == 404
        assert c.post(f"/admin/{kind}/edit/{record.id}", data={"email": "changed@example.org"}).status_code == 404
        assert c.get(f"/admin/{kind}/create").status_code == 404


def test_quota_reservation_csrf_stale_and_audit(console, sync_engine):
    c = console.client
    url = f"/admin/actions/quota/{console.owner.id}"
    form = {**console.form, "version": str(10 * GIB), "amount": "8.9", "unit": "GiB", "is_admin": "true", "storage_used": "0"}
    assert c.post(url, data={**form, "csrf": "bad"}).status_code == 403
    assert c.post(url, data={**form, "confirm": "no"}).status_code == 422
    assert c.post(url, data=form).status_code == 409
    assert c.post(url, data={**form, "amount": "NaN"}).status_code == 422
    assert c.post(url, data={**form, "mode": "add", "amount": "5"}).status_code == 303
    assert c.post(url, data=form).status_code == 409
    with Session(sync_engine) as db:
        user = db.get(User, console.owner.id)
        assert (user.storage_quota, user.storage_used, user.storage_reserved, user.is_admin) == (15 * GIB, 8 * GIB, GIB, False)
        event = db.scalars(select(AdminEvent)).one()
        assert (event.actor_id, event.owner_id, event.before, event.after) == (console.admin.id, user.id, str(10 * GIB), str(15 * GIB))
    assert "Quota change" in c.get(console.url + "?tab=history").text


def test_admin_delete_requires_exact_email_and_csrf(console, sync_engine):
    c = console.client
    action = f"/admin/actions/delete-user/{console.owner.id}"
    detail = c.get(console.url)
    assert "Delete account" in detail.text and f'action="{action}"' not in detail.text
    page = c.get(console.url + "?delete=1")
    assert f'action="{action}"' in page.text and "Delete permanently" in page.text
    assert console.owner.email in page.text and "never-show-this-hash" not in page.text
    token = re.search('name="csrf" value="([^"]+)"', page.text)[1]
    assert c.get(action).status_code == 405
    assert c.post(action, data={"email": console.owner.email}).status_code == 403
    assert c.post(action, data={"csrf": token}).status_code == 422
    assert c.post(action, data={"csrf": token, "email": console.owner.email.upper()}).status_code == 422
    assert c.post(action, data={"csrf": token, "email": console.admin.email}).status_code == 422
    own_url = f"/admin/user/details/{console.admin.id}?delete=1"
    assert "Delete permanently" not in c.get(own_url).text
    assert c.post(f"/admin/actions/delete-user/{console.admin.id}", data={"csrf": token, "email": console.admin.email}).status_code == 409
    with Session(sync_engine) as db:
        assert db.get(User, console.owner.id) is not None
        assert db.scalars(select(AdminEvent)).first() is None


def test_admin_delete_removes_one_account_and_retains_audit(console, sync_engine):
    c = console.client
    action = f"/admin/actions/delete-user/{console.owner.id}"
    form = {"csrf": console.form["csrf"], "email": console.owner.email}
    with Session(sync_engine) as db:
        db.get(User, console.owner.id).is_admin = True
        db.commit()
    c.cookies.set("viewport-admin-language", "ru", path="/admin")
    assert "Удалить без возможности восстановления" in c.get(console.url + "?delete=1").text
    response = c.post(action, data=form)
    assert response.status_code == 303 and response.headers["location"] == "/admin/user/list"
    listing = c.get(response.headers["location"])
    assert "Удаление учётной записи" in listing.text and console.owner.email not in listing.text
    assert c.get(console.url).status_code == 404
    assert c.post(action, data=form).status_code == 404
    history = c.get("/admin/history/list?filter=admins")
    assert "Удаление учётной записи" in history.text and str(console.owner.id) in history.text
    assert console.owner.email not in history.text
    with Session(sync_engine) as db:
        assert db.get(User, console.owner.id) is None
        assert db.get(User, console.admin.id).is_admin
        assert db.get(Project, console.project.id) is None
        assert db.get(ShareLink, console.link.id) is None
        event = db.scalars(select(AdminEvent).where(AdminEvent.action == "delete-user")).one()
        assert (event.actor_id, event.owner_id, event.target_id) == (console.admin.id, console.owner.id, console.owner.id)


def test_reconciliation_counts_only_billable_sources_and_rechecks_snapshot(console, sync_engine):
    c = console.client
    with Session(sync_engine) as db:
        for status in (Status.PENDING, Status.PROCESSING, Status.FAILED):
            db.add(Photo(gallery_id=console.gallery.id, display_name=f"f{status}.jpg", file_size=100, object_key="original", thumbnail_object_key="t", status=status))
        db.commit()
    preview = c.get(console.url + "?check=1")
    version = f"{8 * GIB}:{GIB}:1000:100"
    assert version in preview.text
    url = f"/admin/actions/reconcile/{console.owner.id}"
    assert c.post(url, data={**console.form, "version": "0:0:900:100"}).status_code == 409
    assert c.post(url, data={**console.form, "version": version}).status_code == 303
    assert "Usage counters match" in c.get(console.url + "?check=1").text
    with Session(sync_engine) as db:
        db.get(Gallery, console.gallery.id).is_deleted = True
        db.get(User, console.owner.id).storage_used = 2000
        db.commit()
    assert c.post(url, data={**console.form, "version": "2000:100:1000:100"}).status_code == 409


def test_admin_and_session_guards(console, sync_engine):
    c = console.client
    response = c.post(f"/admin/actions/role/{console.admin.id}", data={**console.form, "version": "1"})
    assert response.status_code == 409 and "last administrator" in response.text
    with Session(sync_engine) as db:
        db.add(RefreshTokenSession(jti_hash="x" * 64, user_id=console.owner.id, family_id=uuid4(), issued_at=datetime.now(UTC), expires_at=datetime.now(UTC) + timedelta(days=1)))
        db.commit()
    page = c.get(console.url + "?tab=sessions").text
    assert "Revoke sessions" in page and "x" * 64 not in page
    assert c.post(f"/admin/actions/revoke/{console.owner.id}", data=console.form).status_code == 303
    assert "Revoke sessions" not in c.get(console.url + "?tab=sessions").text
    assert c.post(f"/admin/actions/role/{console.owner.id}", data={**console.form, "version": "0"}).status_code == 303
    with Session(sync_engine) as db:
        assert db.get(User, console.owner.id).is_admin
        db.get(User, console.admin.id).is_admin = False
        db.commit()
    assert c.post(f"/admin/actions/role/{console.owner.id}", data={**console.form, "version": "1"}).status_code == 302


def test_link_lifecycle(console, sync_engine):
    c = console.client
    url = f"/admin/share-link/details/{console.link.id}"
    version = re.search('name="version" value="([^"]+)"', c.get(url).text)[1]
    form = {**console.form, "version": version, "days": "7"}
    assert c.post(f"/admin/actions/extend/{console.link.id}", data=form).status_code == 303
    assert c.post(f"/admin/actions/disable/{console.link.id}", data=form).status_code == 409
    version = re.search('name="version" value="([^"]+)"', c.get(url).text)[1]
    assert c.post(f"/admin/actions/disable/{console.link.id}", data={**form, "version": version}).status_code == 303
    with Session(sync_engine) as db:
        link = db.get(ShareLink, console.link.id)
        assert link.expires_at == console.link.expires_at + timedelta(days=7)
        assert not link.is_active and link.password_hash == "secret-share-hash"


def test_retry_requires_original_and_charges_only_once(console, sync_engine, monkeypatch):
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        photo.status, photo.processing_error = Status.FAILED, "Processing failed"
        db.commit()
    head = AsyncMock(return_value={"ContentLength": 12})
    delay = Mock()
    monkeypatch.setattr(recovery, "get_s3_client_instance", lambda: SimpleNamespace(head_object=head))
    monkeypatch.setattr(background_tasks.create_thumbnails_batch_task, "delay", delay)
    url = f"/admin/actions/retry/{console.photo.id}"
    form = {**console.form, "version": "3:0:ready"}
    assert console.client.post(url, data=form).status_code == 409
    delay.assert_not_called()
    head.return_value = {"ContentLength": 900}
    assert console.client.post(url, data=form).status_code == 303
    assert console.client.post(url, data=form).status_code == 409
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        assert photo.status == Status.PROCESSING and photo.processing_attempt and photo.retry_dispatch_at is None
        delay.assert_called_once_with([{"photo_id": str(photo.id), "object_key": photo.object_key, "processing_attempt": str(photo.processing_attempt)}])
        assert db.get(User, console.owner.id).storage_used == 8 * GIB + 900


@pytest.mark.parametrize("media_type", ["image", "video"])
def test_retry_dispatch_recovers_after_broker_failure(console, sync_engine, monkeypatch, media_type):
    monkeypatch.setattr("viewport.task_utils.get_sync_session_maker", lambda: sessionmaker(sync_engine))
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        photo.status, photo.media_type = Status.FAILED, media_type
        photo.processing_error = "Processing failed" if media_type == "image" else "Video processing failed"
        photo.uploaded_at = datetime.now(UTC) - timedelta(minutes=20)
        photo.upload_dispatch_at = datetime.now(UTC) - timedelta(minutes=20)
        db.commit()
    head = AsyncMock(return_value={"ContentLength": 900})
    monkeypatch.setattr(recovery, "get_s3_client_instance", lambda: SimpleNamespace(head_object=head))
    task = background_tasks.create_thumbnails_batch_task if media_type == "image" else background_tasks.process_videos_batch_task
    delay = Mock(side_effect=ConnectionError)
    monkeypatch.setattr(task, "delay", delay)
    response = console.client.post(f"/admin/actions/retry/{console.photo.id}", data={**console.form, "version": "3:0:ready"})
    assert response.status_code == 503
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        assert photo.retry_dispatch_at and photo.processing_attempt
        assert photo.upload_dispatch_at is None
        photo.retry_dispatch_at -= timedelta(minutes=6)
        attempt = photo.processing_attempt
        db.commit()
    delay.side_effect = None
    delay.reset_mock()
    background_tasks.reconcile_successful_uploads_task.run()
    background_tasks.reconcile_successful_uploads_task.run()
    delay.assert_called_once_with([{"photo_id": str(console.photo.id), "object_key": console.photo.object_key, "processing_attempt": str(attempt)}])
    with Session(sync_engine) as db:
        assert db.get(Photo, console.photo.id).retry_dispatch_at is None
        assert db.get(User, console.owner.id).storage_used == 8 * GIB + 900


def test_storage_diagnostics_and_decimal_quota(console):
    c = console.client
    page = c.get("/admin/issues/list?check=storage").text
    assert console.owner.email in page and console.admin.email not in page
    assert "Check usage" in page
    form = {**console.form, "amount": "0,125", "unit": "TiB", "version": str(10 * GIB)}
    assert c.post(f"/admin/actions/quota/{console.owner.id}", data=form).status_code == 303
    assert "128 GiB" in c.get(console.url).text


def test_rotation_recovery_checks_revision_and_never_charges_twice(console, sync_engine, monkeypatch):
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        photo.rotation_status, photo.rotation_revision, photo.requested_rotation = "failed", 3, 90
        db.commit()
    head = AsyncMock(return_value={"ContentLength": 900})
    delay = Mock()
    monkeypatch.setattr(recovery, "get_s3_client_instance", lambda: SimpleNamespace(head_object=head))
    monkeypatch.setattr(recovery.rotate_photo_task, "delay", delay)
    endpoint = f"/admin/actions/rotate/{console.photo.id}"
    assert console.client.post(endpoint, data={**console.form, "version": "2:2:failed"}).status_code == 409
    delay.assert_not_called()
    assert console.client.post(endpoint, data={**console.form, "version": "2:3:failed"}).status_code == 303
    delay.assert_called_once_with(str(console.photo.id), 3)
    with Session(sync_engine) as db:
        assert db.get(Photo, console.photo.id).rotation_status == "pending"
        assert db.get(User, console.owner.id).storage_used == 8 * GIB


def test_video_duplicate_failure_preserves_success_and_error_history(console, sync_engine, monkeypatch):
    monkeypatch.setattr("viewport.task_utils.get_sync_session_maker", lambda: sessionmaker(sync_engine))
    s3 = Mock()
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        photo.status, photo.media_type = Status.PROCESSING, "video"
        db.commit()
    target = str(console.photo.id)
    tracker = BatchTaskResult(1)
    tracker.add_error(target, "Video processing failed", exception=RuntimeError("not-for-the-journal"))
    background_tasks._batch_update_video_results(tracker.results, tracker)
    background_tasks._batch_update_video_results(tracker.results, tracker)
    with Session(sync_engine) as db:
        event = db.scalars(select(AdminEvent)).one()
        assert event.after == "Video processing failed"
        assert db.get(User, console.owner.id).storage_used == 8 * GIB - 900
        photo = db.get(Photo, console.photo.id)
        photo.status = Status.PROCESSING
        db.commit()
    success = {"photo_id": target, "status": "success", "playback_object_key": "play.mp4", "thumbnail_object_key": "poster", "duration_ms": 100, "width": 60, "height": 60}
    background_tasks._batch_update_video_results([success], tracker)
    background_tasks._cleanup_video_failure(target, console.photo.object_key, s3, "test", "Invalid video duration")
    s3.delete_object.assert_not_called()
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        assert photo.status == Status.SUCCESSFUL and photo.processing_error is None
        db.delete(photo)
        db.commit()
    history = console.client.get("/admin/history/list?filter=errors").text
    assert "Video processing failed" in history and "not-for-the-journal" not in history


def test_worker_history_survives_file_cleanup_but_not_retention(console, sync_engine, monkeypatch):
    monkeypatch.setattr("viewport.task_utils.get_sync_session_maker", lambda: sessionmaker(sync_engine))
    s3 = Mock()
    s3.get_object.side_effect = ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
    s3.delete_objects.return_value = {}
    monkeypatch.setattr(background_tasks, "get_s3_client", lambda: s3)
    monkeypatch.setattr(background_tasks, "get_s3_settings", lambda: SimpleNamespace(bucket="test"))
    old = datetime.now(UTC) - timedelta(days=32)
    with Session(sync_engine) as db:
        photo = db.get(Photo, console.photo.id)
        photo.status, photo.uploaded_at = Status.PROCESSING, old.replace(tzinfo=None)
        db.add(
            Photo(
                gallery_id=console.gallery.id,
                object_key="pending.jpg",
                thumbnail_object_key="pending.jpg",
                display_name="pending.jpg",
                file_size=50,
                status=Status.PENDING,
                uploaded_at=photo.uploaded_at,
            )
        )
        db.add(AdminEvent(created_at=old, action="image_error", owner_id=console.owner.id, target_id=uuid4()))
        db.add(AdminEvent(created_at=old, action="role", owner_id=console.owner.id, target_id=console.owner.id, actor_id=console.admin.id))
        db.commit()
    background_tasks.create_thumbnails_batch_task.run([{"photo_id": str(console.photo.id), "object_key": console.photo.object_key}])
    assert background_tasks.cleanup_orphaned_uploads_task.run() == {"deleted_count": 2}
    with Session(sync_engine) as db:
        owner = db.get(User, console.owner.id)
        assert (owner.storage_used, owner.storage_reserved) == (8 * GIB - 900, GIB - 50)
        assert sorted(db.scalars(select(AdminEvent.action))) == ["expired_upload", "image_error", "role"]
        assert not db.scalar(select(Photo.id))
    history = console.client.get("/admin/issues/list").text
    assert "pending.jpg" in history and "image.jpg" in history
