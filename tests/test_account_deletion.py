from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select, text, update
from sqlalchemy.orm import Session

from viewport.background_tasks import cleanup_deleted_accounts_task
from viewport.models import AccountCleanup, Gallery, Photo, Project, RefreshTokenSession, ShareLink, User
from viewport.s3_utils import get_s3_client, get_s3_settings


def test_delete_requires_authentication(client, test_user_data):
    assert client.post("/me/delete", json=test_user_data).status_code == 401


@pytest.mark.parametrize("change", [{"password": "incorrect"}, {"email": "other@example.com"}])
def test_wrong_confirmation_preserves_account(authenticated_client, test_user_data, change):
    assert authenticated_client.post("/me/delete", json=test_user_data | change).status_code == 400
    assert authenticated_client.get("/me").json()["email"] == test_user_data["email"]


@pytest.mark.requires_s3
def test_delete_account_and_sweep_late_uploads(authenticated_client, test_user_data, sharelink_data, sync_engine, monkeypatch):
    client = authenticated_client
    sharelink_fixture, gallery = sharelink_data
    gallery_id = UUID(gallery)
    owner_id = UUID(client.get("/me").json()["id"])
    prefix = f"{gallery_id}/"
    other_key = f"{uuid4()}/keep.jpg"
    with Session(sync_engine) as db:
        db.add(Photo(gallery_id=gallery_id, object_key=prefix + "full.jpg", thumbnail_object_key=prefix + "thumb.avif", file_size=1))
        hidden = Gallery(owner_id=owner_id, name="pending cleanup", is_deleted=True)
        db.add(hidden)
        db.flush()
        hidden_id = hidden.id
        db.commit()
    s3 = get_s3_client()
    bucket = get_s3_settings().bucket
    for key in (prefix + "full.jpg", prefix + "thumb.avif", prefix + "old/version.jpg", f"{hidden_id}/video.mp4", other_key):
        s3.put_object(Bucket=bucket, Key=key, Body=b"x")
    s3.create_multipart_upload(Bucket=bucket, Key=prefix + "pending.mov")
    assert client.post("/me/delete", json=test_user_data).status_code == 204
    assert client.get("/me").status_code == 401
    assert client.get(f"/s/{sharelink_fixture}").status_code == 404
    with Session(sync_engine) as db:
        for model in (User, Project, Gallery, Photo, ShareLink, RefreshTokenSession):
            assert db.scalar(select(model)) is None
        assert set(db.scalars(select(AccountCleanup.gallery_id))) == {gallery_id, hidden_id}
    with monkeypatch.context() as patch:
        patch.setattr(s3, "delete_objects", lambda **kwargs: {"Errors": [{"Code": "InternalError"}]})
        assert cleanup_deleted_accounts_task.run() == 0
    with sync_engine.begin() as conn:
        conn.execute(update(AccountCleanup).values(due_at=datetime.now(UTC) - timedelta(minutes=1)))
    assert cleanup_deleted_accounts_task.run() == 2
    assert not s3.list_multipart_uploads(Bucket=bucket, Prefix=prefix).get("Uploads")
    assert [obj["Key"] for obj in s3.list_objects_v2(Bucket=bucket)["Contents"]] == [other_key]
    s3.put_object(Bucket=bucket, Key=prefix + "late.jpg", Body=b"x")
    with sync_engine.begin() as conn:
        conn.execute(update(AccountCleanup).values(due_at=datetime.now(UTC) - timedelta(minutes=1)))
    assert cleanup_deleted_accounts_task.run() == 2
    assert not s3.list_objects_v2(Bucket=bucket, Prefix=prefix).get("Contents")
    with Session(sync_engine) as db:
        assert db.scalar(select(AccountCleanup)) is None


def test_account_delete_queues_more_than_postgres_parameter_limit(authenticated_client, test_user_data, sync_engine):
    owner = UUID(authenticated_client.get("/me").json()["id"])
    with sync_engine.begin() as conn:
        conn.execute(
            text("INSERT INTO galleries (id, owner_id, name, created_at, shooting_date) SELECT gen_random_uuid(), :owner, 'Gallery', now(), CURRENT_DATE FROM generate_series(1, 65536)"),
            {"owner": owner},
        )
    assert authenticated_client.post("/me/delete", json=test_user_data).status_code == 204
    with sync_engine.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM account_cleanup")) == 65536
        assert conn.scalar(text("SELECT count(*) FROM galleries")) == 0
